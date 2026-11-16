/**
 * .autopost — schedule posts to a group, your status or the WhatsApp channel.
 *
 * The wizard (exactly as the owner asked for it):
 *
 *   .autopost                     open the wizard
 *   1 | 2 | 3 | 1,2 | 1,2,3       where to post   (1 group, 2 status, 3 channel)
 *   <when>                        when to post    ("20:30", "in 30", "2h", "now")
 *   <repeat>                      repeat or 1     ("1", "repeat", "7d", "5 every 2h")
 *   <content>                     what to post    (text, photo, video, audio, sticker)
 *   .end autopost                 abort at ANY step
 *
 * Extras (not part of the wizard, but needed once something is scheduled):
 *   .autopost list                what is scheduled in this chat
 *   .autopost stop                stop everything scheduled in this chat
 *
 * Owner only. Jobs are backed by the parent process: they survive a normal
 * reconnect, and are written to data/autopost.json so a bot restart keeps them.
 */
const fs = require('fs');
const path = require('path');
const settings = require('../settings.js');
const isOwnerOrSudo = require('../lib/isOwner');
const { resolveChannelJid } = require('../lib/channelCta');

let downloadMediaMessage = null;
try {
  ({ downloadMediaMessage } = require('@whiskeysockets/baileys'));
} catch (err) {
  console.error('[autopost] baileys media helper unavailable:', err.message);
}

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'autopost.json');
const MEDIA_DIR = path.join(DATA_DIR, 'autopost-media');
const SETTINGS_FILE = path.join(DATA_DIR, 'autopost-settings.json');
const DEFAULT_SETTINGS = { statusAudience: 'all' };

let apSettings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      apSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
    }
  } catch (e) {
    apSettings = { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    ensureDirs();
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(apSettings, null, 2));
  } catch (e) {
    console.error('[autopost] could not save settings:', e.message);
  }
}

const TZ_OFFSET_MIN = 180; // Africa/Kampala = UTC+3, no DST
const SESSION_TTL_MS = 15 * 60 * 1000; // an abandoned setup expires after 15 min
const TICK_MS = 10000;

const sessions = new Map(); // `${chatId}|${senderId}` -> { step, data, at }
let state = { jobs: [] };

// ---------------------------------------------------------------- persistence
function ensureDirs() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
  } catch (e) {}
}

function load() {
  ensureDirs();
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = { jobs: Array.isArray(raw.jobs) ? raw.jobs : [] };
  } catch (e) {
    state = { jobs: [] };
  }
}

function save() {
  try {
    ensureDirs();
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('[autopost] could not save state:', e.message);
  }
}

// ------------------------------------------------------------------- helpers
const TARGET_NAMES = { group: 'Group', status: 'Status', channel: 'Channel' };

function fmtDateTime(d) {
  // Render in Uganda time regardless of the server's clock setting
  const t = new Date(new Date(d).getTime() + TZ_OFFSET_MIN * 60000);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  return `${days[t.getUTCDay()]} ${t.getUTCDate()}/${t.getUTCMonth() + 1} at ${hh}:${mm}`;
}

function fmtInterval(ms) {
  const m = Math.round(ms / 60000);
  if (m % 1440 === 0) return `${m / 1440} day${m / 1440 === 1 ? '' : 's'}`;
  if (m % 60 === 0) return `${m / 60} hour${m / 60 === 1 ? '' : 's'}`;
  return `${m} minute${m === 1 ? '' : 's'}`;
}

/** "15m" "2h" "1d" "30 min" "2 hours" "90" (bare number = minutes) -> ms */
function parseDuration(text) {
  if (!text) return null;
  const m = String(text).toLowerCase().match(/(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes)?/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || 'm').toLowerCase();
  if (unit.startsWith('d')) return n * 86400000;
  if (unit.startsWith('h')) return n * 3600000;
  return n * 60000;
}

/** "20:30" / "8:30pm" / "now" / "in 30" / "2h" -> Date (Uganda time for clocks) */
function parseWhen(text) {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw) return null;

  if (/^(now|sasa|immediately)$/.test(raw)) return new Date(Date.now() + 5000);

  // "in 30", "in 2h", "after 15m"
  const delay = raw.match(/^(?:in|after)\s+(.+)$/);
  if (delay) {
    const ms = parseDuration(delay[1]);
    if (ms) return new Date(Date.now() + ms);
    return null;
  }

  // "tomorrow 08:00"
  const tomorrow = raw.match(/^tomorrow\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  // "20:30", "8:30pm", "08:00"
  const clock = raw.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  const m = tomorrow || clock;
  if (m) {
    let hour = parseInt(m[1], 10);
    const min = parseInt(m[2] || '0', 10);
    const ampm = (tomorrow ? m[3] : m[3]) || null;
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    if (hour > 23 || min > 59) return null;

    const nowUtc = Date.now();
    const nowLocal = new Date(nowUtc + TZ_OFFSET_MIN * 60000);
    let targetLocalMs =
      Date.UTC(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth(), nowLocal.getUTCDate(), hour, min, 0) -
      TZ_OFFSET_MIN * 60000;
    if (tomorrow) targetLocalMs += 86400000;
    while (targetLocalMs <= nowUtc + 1000) targetLocalMs += 86400000; // already passed -> next day
    return new Date(targetLocalMs);
  }

  // bare duration like "30" / "2h"
  const ms = parseDuration(raw);
  if (ms) return new Date(Date.now() + ms);
  return null;
}

/**
 * "1" | "repeat" | "7d" | "5 every 2h" | "every 2h" | "3d every 6h"
 * -> { count, intervalMs, label, endless }
 */
function parseRepeat(text) {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw) return null;

  if (/^(1|once|one|kamwe)$/.test(raw)) {
    return { count: 1, intervalMs: 0, endless: false, label: 'once' };
  }
  if (/^(repeat|daily|every day|everyday|always|endeleza)$/.test(raw)) {
    return { count: Infinity, intervalMs: 86400000, endless: true, label: 'every day (until stopped)' };
  }

  // "<days>d" -> daily for that many days
  const daysOnly = raw.match(/^(\d+(?:\.\d+)?)\s*d(?:ays?)?$/);
  if (daysOnly) {
    const days = Math.max(1, Math.round(parseFloat(daysOnly[1])));
    return { count: days, intervalMs: 86400000, endless: false, label: `every day for ${days} day${days === 1 ? '' : 's'}` };
  }

  // "<count> every <interval>"
  const countEvery = raw.match(/^(\d+)\s*(?:times?)?\s*(?:every|after|each|kila)\s+(.+)$/);
  if (countEvery) {
    const count = Math.max(1, parseInt(countEvery[1], 10));
    const intervalMs = parseDuration(countEvery[2]);
    if (!intervalMs) return null;
    return { count, intervalMs, endless: false, label: `${count} time${count === 1 ? '' : 's'}, every ${fmtInterval(intervalMs)}` };
  }

  // "<days>d every <interval>"
  const daysEvery = raw.match(/^(\d+(?:\.\d+)?)\s*d(?:ays?)?\s*(?:every|after|each)\s+(.+)$/);
  if (daysEvery) {
    const days = Math.max(1, parseFloat(daysEvery[1]));
    const intervalMs = parseDuration(daysEvery[2]);
    if (!intervalMs) return null;
    const count = Math.max(1, Math.floor((days * 86400000) / intervalMs));
    return { count, intervalMs, endless: false, label: `for ${days} day${days === 1 ? '' : 's'}, every ${fmtInterval(intervalMs)}` };
  }

  // "every <interval>" -> endless
  const everyOnly = raw.match(/^(?:every|after|each)\s+(.+)$/);
  if (everyOnly) {
    const intervalMs = parseDuration(everyOnly[1]);
    if (!intervalMs) return null;
    return { count: Infinity, intervalMs, endless: true, label: `every ${fmtInterval(intervalMs)} (until stopped)` };
  }

  // "30m" / "2h" on its own = every 30 minutes / every 2 hours, until stopped
  const bareUnit = raw.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/);
  if (bareUnit) {
    const intervalMs = parseDuration(raw);
    if (intervalMs) return { count: Infinity, intervalMs, endless: true, label: `every ${fmtInterval(intervalMs)} (until stopped)` };
  }

  // bare number = that many repeats, default spacing 24h
  const bare = raw.match(/^(\d+)$/);
  if (bare) {
    const count = parseInt(bare[1], 10);
    if (count === 1) return { count: 1, intervalMs: 0, endless: false, label: 'once' };
    return { count, intervalMs: 86400000, endless: false, label: `${count} times, every day` };
  }

  return null;
}

// --------------------------------------------------------- groups & channels
const LIST_CACHE_MS = 60000;
let groupCache = { at: 0, list: [] };
let channelCache = { at: 0, list: [] };

/** Every group this bot is in: [{ jid, name, size }] sorted by name. */
async function listGroups(sock) {
  if (Date.now() - groupCache.at < LIST_CACHE_MS && groupCache.list.length) return groupCache.list;
  try {
    const all = await sock.groupFetchAllParticipating();
    const list = Object.values(all || {})
      .map((g) => ({
        kind: 'group',
        jid: g.id,
        name: (g.subject || g.id || '').trim(),
        size: g.size || (g.participants || []).length || 0
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    groupCache = { at: Date.now(), list };
    return list;
  } catch (err) {
    console.error('[autopost] could not list groups:', err.message);
    return groupCache.list || [];
  }
}

/**
 * What the bot is allowed to do in a channel.
 * WhatsApp only lets OWNER/ADMIN accounts post; a SUBSCRIBER send is accepted
 * locally and then silently dropped, which is exactly the "posted ok but nothing
 * appeared" trap — so the role is checked before every channel post.
 */
async function channelMeta(sock, jid) {
  const out = { jid, name: jid, role: null, state: null, canPost: false };
  if (typeof sock.newsletterMetadata !== 'function') return out;
  try {
    const md = await sock.newsletterMetadata('jid', jid);
    if (md) {
      if (md.state) out.state = String(md.state);
      // rc14 nests the channel's own fields under thread_metadata and proto
      // strings come back as { text } / { id }
      const raw = md.name || md.thread_metadata?.name || md.threadMetadata?.name;
      const nm = typeof raw === 'string' ? raw : raw?.text || raw?.id;
      if (nm) out.name = nm;
      const role = md.viewer_metadata?.role || md.viewerMetadata?.role || md.role || null;
      if (role) out.role = String(role).toUpperCase();
      out.canPost = ['ADMIN', 'OWNER'].includes(out.role);
    }
  } catch (err) {
    console.error('[autopost] newsletter metadata failed for', jid, '->', err.message);
  }
  return out;
}

/** Every channel we know about (branding channel + any channel we have seen). */
async function listChannels(sock) {
  if (Date.now() - channelCache.at < LIST_CACHE_MS && channelCache.list.length) return channelCache.list;

  const found = new Map();
  const add = (jid) => {
    if (!jid || !String(jid).endsWith('@newsletter')) return;
    if (!found.has(jid)) found.set(jid, { kind: 'channel', jid, name: jid, role: null, canPost: false });
  };

  try {
    const branded = await resolveChannelJid(sock, settings.channelLink, () => {});
    if (branded) add(branded);
  } catch (e) {}

  const envJid = String(process.env.CHANNEL_JID || '').trim();
  if (envJid) add(envJid);

  for (const st of [sock.store, global.store].filter(Boolean)) {
    for (const key of Object.keys(st.chats || {})) if (String(key).endsWith('@newsletter')) add(key);
    for (const key of Object.keys(st.contacts || {})) if (String(key).endsWith('@newsletter')) add(key);
  }

  // real name + what we are allowed to do there
  const list = [];
  for (const ch of found.values()) {
    const meta = await channelMeta(sock, ch.jid);
    list.push({ ...ch, ...meta });
  }

  list.sort((a, b) => a.name.localeCompare(b.name));
  channelCache = { at: Date.now(), list };
  return list;
}

/** Split a long list into pages of 25 so a 200-group account still works. */
const PAGE_SIZE = 25;

function pageOf(list, page) {
  const start = page * PAGE_SIZE;
  return list.slice(start, start + PAGE_SIZE);
}

// ------------------------------------------------------- pick by name / mention
// Numbers are fine for a short list; with 200 groups people want to type the
// name instead ("@Maddix Support Group"). Matching ignores case, emoji, @ and
// punctuation, and a jid fragment works too.
function nameKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchByName(list, query) {
  const q = nameKey(query);
  const digits = String(query || '').replace(/\D/g, '');
  const exact = [];
  const partial = [];
  list.forEach((item, i) => {
    const key = nameKey(item.name);
    const jidDigits = String(item.jid || '').replace(/\D/g, '');
    if (!q && !digits) return;
    if ((q && key === q) || (digits.length >= 5 && jidDigits.endsWith(digits))) exact.push(i);
    else if (q && key.includes(q)) partial.push(i);
  });
  return exact.length ? exact : partial;
}

function commonScore(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (long.includes(short) && short.length >= 3) return 0.9;
  let hits = 0;
  const pool = long.split('');
  for (const ch of short) {
    const at = pool.indexOf(ch);
    if (at >= 0) {
      hits++;
      pool.splice(at, 1);
    }
  }
  return hits / Math.max(short.length, long.length);
}

function numbered(list, idxs, max = 10) {
  return idxs
    .slice(0, max)
    .map((i) => `${i + 1}. *${list[i].name}*`)
    .join('\n');
}

function listMenu(session) {
  const { list, page } = session.data.pending;
  const slice = pageOf(list, page);
  const lines = [];
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));

  slice.forEach((item, i) => {
    const n = page * PAGE_SIZE + i + 1;
    if (item.kind === 'group') {
      lines.push(`${n}. *${item.name}*${item.size ? ` — ${item.size} members` : ''}`);
    } else if (item.canPost) {
      lines.push(`${n}. *${item.name}* — ✅ I can post here (${item.role.toLowerCase()})`);
    } else {
      lines.push(`${n}. *${item.name}* — ⚠️ I am NOT an admin here, so I cannot post`);
    }
  });

  const hasGroups = list.some((x) => x.kind === 'group');
  const hasChannels = list.some((x) => x.kind === 'channel');

  const out = [
    '📮 *Step 1b of 4* — where exactly?',
    '',
    hasGroups && hasChannels ? 'Groups and channels are numbered together:' : '',
    lines.join('\n'),
    '',
    totalPages > 1 ? `_Page ${page + 1} of ${totalPages} — send *more* for the next page._` : '',
    'Reply with the number(s) — *1*, *3*, *1,4*, *2-5*, *all* — or just *mention the name*:',
    '   • *Family* or *@Family* — matches a group or channel by name',
    '   • *@Family, Mods99* — several at once',
    '   • *here* — the group you are sending this from',
    '',
    '_Send_ *.end autopost* _to cancel._'
  ]
    .filter((l) => l !== '')
    .join('\n');

  return out;
}

// ------------------------------------------------------------------- messages
async function say(sock, chatId, text, quoted) {
  try {
    await sock.sendMessage(chatId, { text }, quoted ? { quoted } : undefined);
  } catch (e) {
    console.error('[autopost] send failed:', e.message);
  }
}

function menuRoot() {
  return [
    '🤖 *AUTOPOST*',
    '',
    '1️⃣ *Post* — schedule something new',
    '2️⃣ *Manage jobs* — see, pause, edit or delete what is scheduled',
    '',
    'Reply with *1* or *2*.',
    '',
    '_Send_ *.end autopost* _to cancel._'
  ].join('\n');
}

function jobsMenu(jobs, note = '') {
  const lines = jobs.map(
    (j, i) =>
      `${i + 1}. ${j.paused ? '⏸' : '▶'} ${j.targets.map(targetLabel).join(' + ')}\n    ` +
      `${j.paused ? 'paused' : 'next ' + fmtDateTime(j.nextAt)} · ` +
      `${j.endless ? 'endless' : `${j.sent || 0}/${j.count} sent`} · ${j.content.kind} · ${j.id}`
  );
  return [
    '📋 *YOUR AUTOPOST JOBS*',
    '',
    lines.join('\n'),
    '',
    'Reply with the *number* of the job you want to manage.',
    note,
    '',
    '_Send_ *.end autopost* _to stop here._'
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function actionMenu(job) {
  const state = job.paused ? '⏸ paused' : job.active ? '▶ running' : 'finished';
  return [
    `🆔 *${job.id}* — ${state}`,
    `📍 ${job.targets.map(targetLabel).join(' + ')} · ${job.content.kind}`,
    '',
    'What do you want to do with it?',
    '',
    job.paused ? '1️⃣ *Resume* — start posting again' : '1️⃣ *Pause* — stop posting, keep it',
    '2️⃣ *Edit* — change where / when / repeat / content',
    '3️⃣ *Show* — full details',
    '4️⃣ *Delete* — remove it for good',
    '5️⃣ *Back* — pick another job',
    '',
    'Reply with *1*–*5*.',
    '',
    '_Send_ *.end autopost* _to stop here._'
  ].join('\n');
}

function editMenu(job) {
  return [
    `✏️ *EDITING ${job.id}*`,
    '',
    '1️⃣ *Where* — pick the groups / channel / status again',
    '2️⃣ *When* — change the next run time',
    '3️⃣ *Repeat* — how often it repeats',
    '4️⃣ *Content* — send a new photo / video / audio',
    '5️⃣ *Text* — replace the caption text',
    '6️⃣ *Back*',
    '',
    'Reply with *1*–*6*.',
    '',
    '_Send_ *.end autopost* _to stop here._'
  ].join('\n');
}

function menuWhere() {
  return [
    '📮 *AUTOPOST* — step 1 of 4',
    '',
    'Where should I post?',
    '',
    '1️⃣ Group — I will list every group I am in',
    '2️⃣ Status',
    '3️⃣ Channel — I will list the channels I know',
    '',
    'Reply with *1*, *2*, *3* — or several: *1,2,3*',
    '',
    '_Send_ *.end autopost* _to cancel._'
  ].join('\n');
}

function menuWhen() {
  return [
    '🕒 *Step 2 of 4* — when should it post?',
    '',
    '• A clock time: *20:30* or *8:30pm* (Uganda time, today — tomorrow if it has passed)',
    '• A delay: *in 30* (minutes) or *in 2h*',
    '• Or *now*',
    '',
    '_Send_ *.end autopost* _to cancel._'
  ].join('\n');
}

function menuRepeat() {
  return [
    '🔁 *Step 3 of 4* — repeat or 1?',
    '',
    '• *1* — post once',
    '• *repeat* — every day, until you stop it',
    '• *7d* — every day for 7 days',
    '• *5 every 2h* — 5 posts, two hours apart',
    '• *every 6h* — every 6 hours, until you stop it',
    '• *3d every 6h* — for 3 days, every 6 hours',
    '',
    '_Send_ *.end autopost* _to cancel._'
  ].join('\n');
}

function menuContent() {
  return [
    '📝 *Step 4 of 4* — what should I post?',
    '',
    'Send the *text*, or send the *photo / video / audio / sticker* now (a caption is kept).',
    '',
    '_Send_ *.end autopost* _to cancel._'
  ].join('\n');
}

// ----------------------------------------------------------------- media save
function mediaInfo(message) {
  const m = message.message || {};
  const wrapped = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m;
  if (wrapped.imageMessage) return { kind: 'image', node: wrapped.imageMessage, ext: 'jpg', mimetype: wrapped.imageMessage.mimetype || 'image/jpeg' };
  if (wrapped.videoMessage) return { kind: 'video', node: wrapped.videoMessage, ext: 'mp4', mimetype: wrapped.videoMessage.mimetype || 'video/mp4' };
  if (wrapped.audioMessage) return { kind: 'audio', node: wrapped.audioMessage, ext: 'mp3', mimetype: wrapped.audioMessage.mimetype || 'audio/mpeg' };
  if (wrapped.stickerMessage) return { kind: 'sticker', node: wrapped.stickerMessage, ext: 'webp', mimetype: wrapped.stickerMessage.mimetype || 'image/webp' };
  if (wrapped.documentMessage) return { kind: 'document', node: wrapped.documentMessage, ext: 'bin', mimetype: wrapped.documentMessage.mimetype || 'application/octet-stream' };
  return null;
}

async function downloadTo(sock, message, jobId, info) {
  if (!downloadMediaMessage) throw new Error('media download helper missing');
  const buffer = await downloadMediaMessage(message, 'buffer', {}, {
    logger: { info() {}, error() {}, warn() {}, debug() {}, trace() {}, child() { return this; } },
    reuploadRequest: sock.updateMediaMessage
  });
  if (!buffer || !buffer.length) throw new Error('could not download that media');
  ensureDirs();
  const file = path.join(MEDIA_DIR, `${jobId}.${info.ext}`);
  fs.writeFileSync(file, buffer);
  return file;
}

// ------------------------------------------------------------- delivery proof
// "ok" from sendMessage only means the frame was written to the socket. WhatsApp
// accepts a post and then silently drops it in several situations (wrong role, a
// newsletter that no longer exists, a companion-device restriction...). To be able
// to say what really happened we watch the message's own status updates: a server
// ack (>= 2) means it is on WhatsApp's side, ERROR (0) means it was rejected.
const ackWaiters = new Map();

function watchAcks(sock) {
  if (!sock || !sock.ev || sock.__apAckWatch) return;
  sock.__apAckWatch = true;
  try {
    sock.ev.on('messages.update', (updates) => {
      for (const u of updates || []) {
        const id = u?.key?.id;
        if (!id) continue;
        const waiter = ackWaiters.get(id);
        if (!waiter) continue;
        const st = Number(u.update?.status);
        if (st === 0) waiter({ verdict: 'rejected', detail: u.update });
        else if (st >= 2) waiter({ verdict: 'confirmed', detail: u.update });
      }
    });
  } catch (err) {
    console.error('[autopost] could not watch acks:', err.message);
  }
}

/** Send, then wait for WhatsApp's own verdict on the message. */
async function sendVerified(sock, jid, payload, opts = {}, waitMs = 15000) {
  watchAcks(sock);
  const extra = typeof opts === 'number' ? undefined : opts;
  if (typeof opts === 'number') waitMs = opts;
  const sent = await sock.sendMessage(jid, payload, extra);
  const id = sent?.key?.id;
  if (!id) return 'sent';
  const res = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      ackWaiters.delete(id);
      resolve({ verdict: 'noack' });
    }, waitMs);
    ackWaiters.set(id, (v) => {
      clearTimeout(timer);
      ackWaiters.delete(id);
      resolve(v);
    });
  });

  let text;
  if (res.verdict === 'confirmed') text = 'ok';
  else if (res.verdict === 'rejected') text = 'REJECTED';
  else text = 'posted (WhatsApp raised no error)';

  return { text, key: sent.key, detail: res.detail || null, msgId: id };
}

/** Turn whatever WhatsApp sent back into something readable. */
function rejectReason(detail) {
  if (!detail) return 'no reason given';
  const bits = [];
  if (detail.messageStubType) bits.push(String(detail.messageStubType));
  if (Array.isArray(detail.messageStubParameters)) bits.push(detail.messageStubParameters.join(' '));
  if (detail.status !== undefined) bits.push(`status=${detail.status}`);
  const txt = bits.join(' · ').replace(/\s+/g, ' ').trim();
  return txt ? txt.slice(0, 200) : JSON.stringify(detail).slice(0, 200);
}

// -------------------------------------------------------------------- posting
function payloadFor(content) {
  const caption = content.text || '';
  switch (content.kind) {
    case 'text':
      return { text: caption };
    case 'image':
      return { image: fs.readFileSync(content.file), caption };
    case 'video':
      return { video: fs.readFileSync(content.file), caption };
    case 'audio':
      return { audio: fs.readFileSync(content.file), mimetype: content.mimetype || 'audio/mpeg' };
    case 'sticker':
      return { sticker: fs.readFileSync(content.file) };
    case 'document':
      return {
        document: fs.readFileSync(content.file),
        mimetype: content.mimetype || 'application/octet-stream',
        fileName: content.fileName || path.basename(content.file)
      };
    default:
      return null;
  }
}

let participantCache = { at: 0, list: [] };

/** Everyone the bot shares a group with — a real audience, unlike store.contacts. */
async function groupParticipants(sock) {
  if (Date.now() - participantCache.at < 5 * 60000 && participantCache.list.length) {
    return participantCache.list;
  }
  const set = new Set();
  let lids = 0;
  try {
    const all = await sock.groupFetchAllParticipating();
    for (const g of Object.values(all || {})) {
      for (const p of g.participants || []) {
        const raw = p.id || p.jid || p.phoneNumber || '';
        if (typeof raw === 'string' && raw.endsWith('@s.whatsapp.net')) {
          set.add(raw);
          continue;
        }
        // newer groups address members by LID; map it back to the phone number
        if (p.phoneNumber && String(p.phoneNumber).endsWith('@s.whatsapp.net')) {
          set.add(String(p.phoneNumber));
          continue;
        }
        if (typeof raw === 'string' && raw.endsWith('@lid')) {
          lids++;
          try {
            const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(raw);
            if (pn && String(pn).endsWith('@s.whatsapp.net')) set.add(String(pn));
          } catch (e) {}
        }
      }
    }
    console.log(`[autopost] group participants: ${set.size} phone numbers, ${lids} lid-only`);
    participantCache = { at: Date.now(), list: [...set] };
  } catch (err) {
    console.error('[autopost] could not read group participants:', err.message);
  }
  return participantCache.list;
}

async function statusJidList(sock) {
  const seen = new Set(statusJidListSync(sock));
  const mode = apSettings.statusAudience || 'all';
  if (mode !== 'contacts') {
    for (const id of await groupParticipants(sock)) seen.add(id);
  }
  return [...seen].slice(0, 5000);
}

function statusJidListSync(sock) {
  // A status only reaches the JIDs listed here. LID addresses are not valid
  // status recipients, so only phone-number JIDs are kept.
  const out = new Set();
  const add = (id) => {
    const jid = typeof id === 'string' ? id.trim() : '';
    if (jid.endsWith('@s.whatsapp.net')) out.add(jid);
  };

  for (const st of [sock?.store, global.store].filter(Boolean)) {
    for (const [id, c] of Object.entries(st.contacts || {})) {
      add(id);
      if (c?.phoneNumber) add(String(c.phoneNumber));
      if (c?.id && String(c.id).endsWith('@s.whatsapp.net')) add(String(c.id));
    }
    for (const [id, c] of Object.entries(st.chats || {})) {
      add(id);
      if (c?.phoneNumber) add(String(c.phoneNumber));
    }
    for (const meta of Object.values(st.groupMetadata || {})) {
      for (const p of meta?.participants || []) {
        add(p.id || p.jid);
        add(p.phoneNumber);
      }
    }
  }

  const owner = String(settings.ownerNumber || '').replace(/\D/g, '');
  if (owner) add(`${owner}@s.whatsapp.net`);

  // never post a status to nobody
  const me = sock?.user?.id;
  if (me && String(me).includes('@s.whatsapp.net')) add(me);

  return [...out];
}

async function postOnce(sock, job) {
  const content = job.content || {};
  const results = [];

  // Targets are {kind, jid, name}. Jobs created before the picker existed only
  // had the strings 'group' / 'status' / 'channel' — accept both.
  const targets = (job.targets || []).map((t) =>
    typeof t === 'string'
      ? { kind: t, jid: t === 'group' ? job.chatId : t === 'channel' ? job.channelJid : null, name: t }
      : t
  );

  for (const target of targets) {
    const kind = target.kind;
    const label = target.name && target.name !== target.jid ? target.name : kind;
    try {
      if (kind === 'group') {
        const groupJid = target.jid || job.chatId;
        if (!String(groupJid || '').endsWith('@g.us')) {
          results.push(`group ${label}: skipped (no group jid)`);
          continue;
        }
        if (content.kind === 'text') {
          await sock.sendMessage(groupJid, { text: content.text });
        } else {
          await sock.sendMessage(groupJid, payloadFor(content));
        }
        results.push(`group ${label}: ok`);
      } else if (kind === 'status') {
        if (!['text', 'image', 'video'].includes(content.kind)) {
          results.push(`status: skipped (WhatsApp status cannot carry a ${content.kind})`);
          continue;
        }
        const payload = content.kind === 'text' ? { text: content.text } : payloadFor(content);
        const audience = await statusJidList(sock);
        const out = await sendVerified(
          sock,
          'status@broadcast',
          payload,
          { statusJidList: audience, backgroundColor: '#000000', font: 1 },
          8000
        );
        job.lastVerdict = out.text;
        job.lastMsgId = out.msgId;
        job.lastChannelJid = null;
        console.log(`[autopost] status audience: ${audience.length} contact(s)`);
        if (out.text === 'REJECTED') {
          const why = rejectReason(out.detail);
          console.error(`[autopost] status rejected: ${why} raw=${JSON.stringify(out.detail)}`);
          results.push(`status: NOT DELIVERED — WhatsApp said: ${why}`);
        } else {
          results.push(`status: ${out.text} · sent to ${audience.length} number(s)`);
        }
      } else if (kind === 'channel') {
        const channelJid = target.jid || (await resolveChannelJid(sock, settings.channelLink, () => {}));
        if (!channelJid) {
          results.push(`channel ${label}: skipped (could not resolve it)`);
          continue;
        }
        // A subscriber "send" is accepted locally and dropped by WhatsApp, so
        // verify we are an admin before claiming success.
        const meta = await channelMeta(sock, channelJid);
        if (!meta.canPost && meta.role) {
          results.push(
            `channel ${meta.name}: NOT SENT (the bot is ${meta.role ? meta.role.toLowerCase() : 'not an admin'} there — ` +
              'make this number an admin of the channel)'
          );
          continue;
        }
        const out =
          content.kind === 'text'
            ? await sendVerified(sock, channelJid, { text: content.text })
            : await sendVerified(sock, channelJid, payloadFor(content));
        job.lastVerdict = out.text;
        job.lastMsgId = out.msgId;
        job.lastChannelJid = channelJid;
        // diagnostic jobs can wipe their own post so a test leaves no trace
        if (job.deleteAfterSend && out.text !== 'REJECTED') {
          try { await sock.sendMessage(channelJid, { delete: out.key }); } catch (e) {}
        }
        if (out.text === 'REJECTED') {
          const why = rejectReason(out.detail);
          console.error(`[autopost] channel ${meta.name} rejected: ${why} raw=${JSON.stringify(out.detail)}`);
          results.push(`channel ${meta.name}: NOT DELIVERED — WhatsApp said: ${why}`);
        } else {
          results.push(`channel ${meta.name}: ${out.text}`);
        }
      }
    } catch (err) {
      results.push(`${kind} ${label}: failed (${err.message})`);
      console.error(`[autopost] ${kind} post failed:`, err.message);
    }
  }

  job.sent = (job.sent || 0) + 1;
  job.lastRunAt = new Date().toISOString();
  job.lastResult = results.join(' | ');

  // Tell the owner in the chat where they set it up — silence was the worst
  // part of "it says posted but nothing appeared".
  const problems = results.filter((r) => /NOT SENT|NOT DELIVERED|failed|skipped/i.test(r));
  if (problems.length) {
    try {
      await sock.sendMessage(job.chatId, {
        text:
          '⚠️ *AUTOPOST PROBLEM*\n\n' +
          problems.map((p) => `• ${p}`).join('\n') +
          '\n\nSend *.autopost channels* to see what I am allowed to post to.'
      });
    } catch (e) {}
  }

  if (job.endless) {
    job.nextAt = new Date(Date.now() + job.intervalMs).toISOString();
  } else if (job.sent < job.count) {
    job.nextAt = new Date(Date.now() + (job.intervalMs || 86400000)).toISOString();
  } else {
    job.active = false;
    job.nextAt = null;
    if (job.content && job.content.file) {
      try { fs.unlinkSync(job.content.file); } catch (e) {}
    }
  }
  save();
  return results;
}

// Always-on scheduler: one light timer for every job in this process.
function startScheduler(getSock) {
  if (startScheduler.__started) return;
  startScheduler.__started = true;
  // Resume whatever was scheduled before a restart — but never clobber jobs
  // that were created in this process already.
  if (!state.jobs.length) load();
  loadSettings();

  // Log the channel roles once per boot so "it says sent but nothing appeared"
  // can be answered straight from pm2 logs.
  setTimeout(async () => {
    try {
      const sock = getSock();
      if (!sock) return;
      console.log(`[autopost] status audience would be ${(await statusJidList(sock)).length} contact(s)`);
      const list = await listChannels(sock);
      if (!list.length) return console.log('[autopost] no channels seen by this account yet');
      for (const c of list) {
        console.log(`[autopost] channel "${c.name}" ${c.jid} role=${c.role || 'unknown'} canPost=${c.canPost}`);
      }
    } catch (err) {
      console.error('[autopost] channel diagnostic failed:', err.message);
    }
  }, 45000);

  setInterval(async () => {
    const now = Date.now();
    // drop expired wizard sessions
    for (const [key, s] of sessions) {
      if (now - s.at > SESSION_TTL_MS) sessions.delete(key);
    }

    // !j.running matters: a channel post waits for WhatsApp's ack, which can
    // outlast a tick — without this the same job is fired twice.
    const due = state.jobs.filter(
      (j) => j.active && !j.running && j.nextAt && new Date(j.nextAt).getTime() <= now
    );
    if (!due.length) return;

    const sock = typeof getSock === 'function' ? getSock() : null;
    if (!sock) return; // not connected yet — try again on the next tick

    for (const job of due) {
      try {
        job.running = true;
        const results = await postOnce(sock, job);
        console.log(`[autopost] ${job.id} sent ${job.sent}/${job.endless ? '∞' : job.count} -> ${results.join(', ')}`);
      } catch (err) {
        console.error('[autopost] job failed:', err.message);
        job.lastError = err.message;
        job.nextAt = new Date(Date.now() + 5 * 60000).toISOString();
      } finally {
        job.running = false;
        save();
      }
    }
  }, TICK_MS);
}

// -------------------------------------------------------------------- wizard
function sessionKey(chatId, senderId) {
  return `${chatId}|${senderId}`;
}

function isActive(chatId, senderId) {
  const s = sessions.get(sessionKey(chatId, senderId));
  if (!s) return false;
  if (Date.now() - s.at > SESSION_TTL_MS) {
    sessions.delete(sessionKey(chatId, senderId));
    return false;
  }
  return true;
}

function targetLabel(t) {
  if (typeof t === 'string') return TARGET_NAMES[t] || t;
  if (t.kind === 'status') return 'Status';
  return t.name && t.name !== t.jid ? `${TARGET_NAMES[t.kind]} → ${t.name}` : TARGET_NAMES[t.kind] || t.kind;
}

function summary(job) {
  const where = job.targets.map(targetLabel).join(', ');
  const rep = job.endless
    ? `every ${fmtInterval(job.intervalMs)} until you stop it`
    : job.count === 1
      ? 'once'
      : `${job.count} times, every ${fmtInterval(job.intervalMs)}`;
  const what =
    job.content.kind === 'text'
      ? `text (${job.content.text.length} characters)`
      : `${job.content.kind}${job.content.text ? ' with caption' : ''}`;

  return [
    '✅ *AUTOPOST SCHEDULED*',
    '',
    `📍 Where: *${where}*`,
    `🕒 First post: *${fmtDateTime(job.nextAt)}*`,
    `🔁 Repeat: *${rep}*`,
    `📝 Content: ${what}`,
    `🆔 Job: ${job.id}`,
    '',
    'The bot must stay online for it to run.',
    'Send *.autopost list* to see it, *.autopost stop* to cancel it.'
  ].join('\n');
}

async function finish(sock, chatId, quoted, session) {
  const d = session.data;

  // Editing an existing job: keep its id, replace everything else.
  if (session.editJobId) {
    const job = state.jobs.find((j) => j.id === session.editJobId && j.chatId === chatId);
    if (job) {
      const oldFile = job.content && job.content.file;
      const newFile = d.content && d.content.file;
      // only the parts the owner actually walked through are replaced
      if (d.targets) job.targets = d.targets;
      if (d.when) job.nextAt = d.when.toISOString();
      if (d.repeat) {
        job.intervalMs = d.repeat.intervalMs || job.intervalMs || 86400000;
        job.count = d.repeat.endless ? null : d.repeat.count;
        job.endless = !!d.repeat.endless;
        job.sent = 0;
      }
      if (d.content) job.content = d.content;
      job.active = true;
      job.paused = false;
      delete job.pausedAt;
      delete job.lastResult;
      delete job.lastVerdict;
      save();
      if (oldFile && oldFile !== newFile) {
        try { fs.unlinkSync(oldFile); } catch (e) {}
      }
      await say(
        sock,
        chatId,
        summary(job).replace('✅ *AUTOPOST SCHEDULED*', '✅ *AUTOPOST UPDATED*').replace('Job: ' + job.id, 'Job: ' + job.id + ' (edited)'),
        quoted
      );
      return;
    }
  }
  const job = {
    id: `AP${Date.now().toString().slice(-6)}`,
    chatId,
    targets: d.targets,
    nextAt: d.when.toISOString(),
    intervalMs: d.repeat.intervalMs || 86400000,
    count: d.repeat.endless ? null : d.repeat.count,
    endless: !!d.repeat.endless,
    sent: 0,
    active: true,
    createdAt: new Date().toISOString(),
    content: d.content
  };
  state.jobs.push(job);
  save();
  await say(sock, chatId, summary(job), quoted);
}

async function step(sock, message, ctx) {
  const key = sessionKey(ctx.chatId, ctx.senderId);
  const session = sessions.get(key);
  const text = (ctx.rawText || '').trim();
  const quoted = message;

  if (session) session.at = Date.now();

  // ---------------------------------------------------------------- cancel
  if (/^\.end\s*autopost$/i.test(text)) {
    sessions.delete(key);
    await say(sock, ctx.chatId, '🛑 Autopost setup cancelled. Nothing was scheduled.', quoted);
    return true;
  }

  // Any explicit .autopost command wins over a half-finished menu/wizard.
  if (/^\.autopost\s+\S/.test(text) && sessions.has(key)) {
    sessions.delete(key);
    session.step = 'none'; // the running flow must not swallow the command
  }

  // ------------------------------------------------------------ root menu
  if (session && session.step === 'menu') {
    const mine = state.jobs.filter((j) => j.chatId === ctx.chatId && (j.active || j.paused));
    if (/^1$|^post$|^new$|^schedule$/i.test(text)) {
      session.step = 'where';
      session.data = {};
      await say(sock, ctx.chatId, menuWhere(), quoted);
      return true;
    }
    if (/^2$|^manage$|^jobs?$|^list$/i.test(text)) {
      if (!mine.length) {
        sessions.delete(key);
        await say(sock, ctx.chatId, '📭 Nothing scheduled in this chat yet. Send *.autopost* → *1* to create one.', quoted);
        return true;
      }
      session.step = 'jobs';
      session.jobs = mine.map((j) => j.id);
      await say(sock, ctx.chatId, jobsMenu(mine), quoted);
      return true;
    }
    await say(sock, ctx.chatId, '❓ Reply *1* to post, or *2* to manage jobs.\n\n' + menuRoot(), quoted);
    return true;
  }

  // -------------------------------------------------------- pick a job
  if (session && session.step === 'jobs') {
    if (/^(back|menu)$/i.test(text)) {
      session.step = 'menu';
      await say(sock, ctx.chatId, menuRoot(), quoted);
      return true;
    }
    const mine = (session.jobs || [])
      .map((id) => state.jobs.find((j) => j.id === id))
      .filter(Boolean);
    const n = parseInt((text.match(/^\s*(\d+)\s*$/) || [])[1], 10);
    if (!Number.isFinite(n) || n < 1 || n > mine.length) {
      await say(sock, ctx.chatId, `❓ Reply with a number between 1 and ${mine.length}.\n\n` + jobsMenu(mine), quoted);
      return true;
    }
    session.jobId = mine[n - 1].id;
    session.step = 'action';
    await say(sock, ctx.chatId, actionMenu(mine[n - 1]), quoted);
    return true;
  }

  // ---------------------------------------------------- what to do with it
  if (session && session.step === 'action') {
    const job = state.jobs.find((j) => j.id === session.jobId);
    if (!job) {
      sessions.delete(key);
      await say(sock, ctx.chatId, '❓ That job no longer exists.', quoted);
      return true;
    }

    if (/^(4|delete|remove)$/i.test(text)) {
      if (job.content && job.content.file) {
        try { fs.unlinkSync(job.content.file); } catch (e) {}
      }
      state.jobs.splice(state.jobs.indexOf(job), 1);
      save();
      sessions.delete(key);
      await say(sock, ctx.chatId, `🗑️ Deleted *${job.id}*. Its saved media was removed too.`, quoted);
      return true;
    }

    if (/^(1|pause|resume|start|stop)$/i.test(text)) {
      if (job.paused) {
        const now = Date.now();
        job.active = true;
        job.paused = false;
        delete job.pausedAt;
        if (!job.nextAt || new Date(job.nextAt).getTime() <= now) {
          job.nextAt = new Date(now + (job.intervalMs || 86400000)).toISOString();
        }
        save();
        await say(sock, ctx.chatId, `▶ *${job.id}* resumed — next run ${fmtDateTime(job.nextAt)}.`, quoted);
      } else {
        job.active = false;
        job.paused = true;
        job.pausedAt = new Date().toISOString();
        save();
        await say(sock, ctx.chatId, `⏸ *${job.id}* paused. Nothing will post until you resume it.`, quoted);
      }
      await say(sock, ctx.chatId, actionMenu(job), quoted);
      return true;
    }

    if (/^(2|edit|change)$/i.test(text)) {
      session.editJobId = job.id;
      session.step = 'editmenu';
      await say(sock, ctx.chatId, editMenu(job), quoted);
      return true;
    }

    if (/^(3|show|info|details?)$/i.test(text)) {
      const rep = job.endless
        ? `endless, every ${fmtInterval(job.intervalMs)}`
        : job.count === 1
          ? 'once'
          : `${job.count} times, every ${fmtInterval(job.intervalMs)}`;
      await say(
        sock,
        ctx.chatId,
        [
          `🆔 *${job.id}* — ${job.paused ? 'paused' : job.active ? 'running' : 'finished'}`,
          '',
          `📍 Where: ${job.targets.map(targetLabel).join(' + ')}`,
          `🕒 ${job.paused ? 'paused' : 'next ' + fmtDateTime(job.nextAt)}`,
          `🔁 Repeat: ${rep}`,
          `📝 Content: ${job.content.kind}${job.content.text ? ' — ' + job.content.text.slice(0, 60) : ''}`,
          `📊 ${job.endless ? 'endless' : `${job.sent || 0}/${job.count} sent`}`,
          job.lastResult ? `\nLast run: ${job.lastResult}` : '',
          '',
          actionMenu(job)
        ].join('\n'),
        quoted
      );
      return true;
    }

    if (/^(5|back)$/i.test(text)) {
      const mine = state.jobs.filter((j) => j.chatId === ctx.chatId && (j.active || j.paused));
      session.step = 'jobs';
      session.jobs = mine.map((j) => j.id);
      await say(sock, ctx.chatId, jobsMenu(mine), quoted);
      return true;
    }

    await say(sock, ctx.chatId, '❓ Reply *1*–*5*.\n\n' + actionMenu(job), quoted);
    return true;
  }

  // ------------------------------------------------------------ edit menu
  if (session && session.step === 'editmenu') {
    const job = state.jobs.find((j) => j.id === session.editJobId);
    if (!job) {
      sessions.delete(key);
      await say(sock, ctx.chatId, '❓ That job no longer exists.', quoted);
      return true;
    }

    if (/^(1|where|targets?)$/i.test(text)) {
      session.editOnly = 'targets';
      session.data = {};
      session.step = 'where';
      await say(sock, ctx.chatId, menuWhere(), quoted);
      return true;
    }
    if (/^(2|when|time|next)$/i.test(text)) {
      session.step = 'editwhen';
      await say(sock, ctx.chatId, `🕒 When should *${job.id}* next run?\n\n• *21:30* or *8:30pm*\n• *in 30* or *in 2h*\n• *now*`, quoted);
      return true;
    }
    if (/^(3|repeat|frequency)$/i.test(text)) {
      session.step = 'editrepeat';
      await say(
        sock,
        ctx.chatId,
        `🔁 How should *${job.id}* repeat?\n\n• *1* once · *7d* daily for 7 days\n• *every 3h* · *5 every 2h* · *3d every 6h*`,
        quoted
      );
      return true;
    }
    if (/^(4|content|media|photo|image|video)$/i.test(text)) {
      session.step = 'content';
      session.data = {};
      await say(sock, ctx.chatId, `📝 Send the new content for *${job.id}* — text, photo, video, audio or sticker.`, quoted);
      return true;
    }
    if (/^(5|text|caption)$/i.test(text)) {
      session.step = 'edittext';
      await say(sock, ctx.chatId, `📝 Send the new caption text for *${job.id}*.`, quoted);
      return true;
    }
    if (/^(6|back)$/i.test(text)) {
      session.step = 'action';
      await say(sock, ctx.chatId, actionMenu(job), quoted);
      return true;
    }
    await say(sock, ctx.chatId, '❓ Reply *1*–*6*.\n\n' + editMenu(job), quoted);
    return true;
  }

  // --------------------------------------------------------- single edits
  if (session && session.step === 'editwhen') {
    const job = state.jobs.find((j) => j.id === session.editJobId);
    const when = parseWhen(text);
    if (!job) {
      sessions.delete(key);
      return true;
    }
    if (!when) {
      await say(sock, ctx.chatId, '❌ I did not understand that time. Try *21:30*, *8:30pm*, *in 30* or *now*.', quoted);
      return true;
    }
    job.nextAt = when.toISOString();
    job.active = true;
    job.paused = false;
    save();
    session.step = 'action';
    await say(sock, ctx.chatId, `✅ *${job.id}* will next run ${fmtDateTime(job.nextAt)}.\n\n` + actionMenu(job), quoted);
    return true;
  }

  if (session && session.step === 'editrepeat') {
    const job = state.jobs.find((j) => j.id === session.editJobId);
    const rep = parseRepeat(text);
    if (!job) {
      sessions.delete(key);
      return true;
    }
    if (!rep) {
      await say(sock, ctx.chatId, '❌ I did not understand that. Try *1*, *7d*, *every 3h*, *5 every 2h* or *3d every 6h*.', quoted);
      return true;
    }
    job.intervalMs = rep.intervalMs || job.intervalMs || 86400000;
    job.count = rep.endless ? null : rep.count;
    job.endless = !!rep.endless;
    job.sent = 0;
    job.active = true;
    job.paused = false;
    save();
    session.step = 'action';
    await say(
      sock,
      ctx.chatId,
      `✅ *${job.id}* now repeats ${job.endless ? `every ${fmtInterval(job.intervalMs)} (endless)` : `${job.count} time(s), every ${fmtInterval(job.intervalMs)}`}. Counter reset.\n\n` +
        actionMenu(job),
      quoted
    );
    return true;
  }

  if (session && session.step === 'edittext') {
    const job = state.jobs.find((j) => j.id === session.editJobId);
    if (!job) {
      sessions.delete(key);
      return true;
    }
    if (!text) {
      await say(sock, ctx.chatId, '❓ Send the new text.', quoted);
      return true;
    }
    if (job.content && job.content.file) {
      try { fs.unlinkSync(job.content.file); } catch (e) {}
    }
    job.content = { kind: 'text', text };
    save();
    session.step = 'action';
    await say(sock, ctx.chatId, `✅ Caption of *${job.id}* replaced.\n\n` + actionMenu(job), quoted);
    return true;
  }

  // ------------------------------------------------------------------ start
  if (/^\.autopost\s*$/i.test(text)) {
    if (sessions.has(key)) {
      await say(sock, ctx.chatId, '⚠️ You already have an autopost setup open — answer the question, or send *.end autopost* to cancel it.', quoted);
      return true;
    }
    sessions.set(key, { step: 'menu', data: {}, at: Date.now() });
    await say(sock, ctx.chatId, menuRoot(), quoted);
    return true;
  }

  // ------------------------------------------- list / stop (any time)
  if (/^\.autopost\s+audience(\s+(contacts|groups|all))?$/i.test(text)) {
    const m = text.match(/^\.autopost\s+audience(?:\s+(contacts|groups|all))?$/i);
    if (m[1]) {
      apSettings.statusAudience = m[1].toLowerCase();
      saveSettings();
    }
    const contacts = statusJidListSync(sock).length;
    const groups = (await groupParticipants(sock)).length;
    const mode = apSettings.statusAudience;
    await say(
      sock,
      ctx.chatId,
      [
        '👥 *STATUS AUDIENCE*',
        '',
        `Mode: *${mode}*`,
        `• all — every number I know (address book + chats + group members): ${groups}`,
        `• contacts — my address book only: ${contacts}`,
        '',
        `A status right now goes to *${(await statusJidList(sock)).length} recipient(s)*.`,
        '',
        'Change it with *.autopost audience all* or *.autopost audience contacts*.'
      ].join('\n'),
      quoted
    );
    return true;
  }

  if (/^\.autopost\s+undo$/i.test(text)) {
    const job = [...state.jobs].reverse().find((j) => j.lastMsgId && j.lastChannelJid);
    if (!job) {
      await say(
        sock,
        ctx.chatId,
        '🤷 I do not have the id of any channel post to delete.\n\n' +
          'The bot only started recording post ids now, so anything sent before that ' +
          'has to be removed by hand: open the channel → long-press the post → *Delete*.\n' +
          'Any post made from now on can be removed with *.autopost undo*.',
        quoted
      );
      return true;
    }
    try {
      await sock.sendMessage(job.lastChannelJid, { delete: { remoteJid: job.lastChannelJid, id: job.lastMsgId, fromMe: true } });
      await say(sock, ctx.chatId, `🗑️ Deleted the last channel post of job ${job.id}.`, quoted);
    } catch (err) {
      await say(sock, ctx.chatId, `❌ Could not delete it: ${err.message}`, quoted);
    }
    return true;
  }

  if (/^\.autopost\s+(selftest|self-test|test-channel)$/i.test(text)) {
    const channels = await listChannels(sock);
    const chan = channels.find((c) => c.canPost) || channels[0];
    if (!chan) {
      await say(sock, ctx.chatId, '📭 I could not find a channel to test. Open the channel once from this number and try again.', quoted);
      return true;
    }
    await say(sock, ctx.chatId, `🧪 Posting a test message to *${chan.name}* — it deletes itself as soon as WhatsApp confirms.`, quoted);
    const out = await sendVerified(sock, chan.jid, { text: 'Maddix autopost self-test — this message deletes itself.' });
    if (out.text === 'ok') {
      try {
        await sock.sendMessage(chan.jid, { delete: out.key });
        await say(sock, ctx.chatId, `✅ *${chan.name}* accepted the post and I removed it again.\nChannel role: ${chan.role || 'unknown'} · state: ${chan.state || 'unknown'}`, quoted);
      } catch (err) {
        await say(sock, ctx.chatId, `✅ *${chan.name}* accepted the post (delete failed: ${err.message} — remove it by hand).`, quoted);
      }
    } else if (out.text === 'REJECTED') {
      const why = rejectReason(out.detail);
      await say(
        sock,
        ctx.chatId,
        `❌ WhatsApp rejected a post to *${chan.name}*.\n\n*Reason:* ${why}\nRole: ${chan.role || 'unknown'} · state: ${chan.state || 'unknown'}\n\`${chan.jid}\``,
        quoted
      );
    } else {
      await say(sock, ctx.chatId, `⚠️ *${chan.name}* took the post but never acknowledged it. Check the channel; if it is there I will remove it manually.`, quoted);
    }
    channelCache = { at: 0, list: [] };
    return true;
  }

  if (/^\.autopost\s+(channels?|newsletters?)$/i.test(text)) {
    const channels = await listChannels(sock);
    if (!channels.length) {
      await say(sock, ctx.chatId, '📭 I could not find any WhatsApp channel. Open the channel once from this account, then try again.', quoted);
      return true;
    }
    const lines = channels.map(
      (c, i) =>
        `${i + 1}. *${c.name}*\n    ${c.canPost ? `✅ can post (${c.role.toLowerCase()})` : `⚠️ cannot post (${c.role ? c.role.toLowerCase() : 'unknown role'})`}` +
        `${c.state ? ` · channel state: ${c.state}` : ''} · \`${c.jid}\``
    );
    await say(
      sock,
      ctx.chatId,
      '📢 *Channels I know about*\n\n' +
        lines.join('\n') +
        '\n\nWhatsApp only lets an admin post to a channel — add this number as an admin in *Channel info → Admins* and run *.autopost* again.',
      quoted
    );
    return true;
  }

  if (/^\.autopost\s+(list|jobs|manage)$/i.test(text)) {
    const mine = state.jobs.filter((j) => j.chatId === ctx.chatId && (j.active || j.paused));
    if (!mine.length) {
      await say(sock, ctx.chatId, '📭 Nothing scheduled in this chat. Send *.autopost* to create one.', quoted);
      return true;
    }
    sessions.set(key, { step: 'jobs', jobs: mine.map((j) => j.id), data: {}, at: Date.now() });
    await say(sock, ctx.chatId, jobsMenu(mine), quoted);
    return true;
  }

  // ------------------------------------------------- pause / resume / delete
  const manageable = /^\.autopost\s+(pause|resume|unpause|delete|remove|show|info|stop|off|cancel)(?:\s+(\S+))?\s*$/i.exec(text);
  if (manageable) {
    const action = manageable[1].toLowerCase();
    const arg = (manageable[2] || '').toUpperCase();
    const all = !arg || arg === 'ALL';
    const mine = state.jobs.filter((j) => j.chatId === ctx.chatId);
    const picked = all ? mine : mine.filter((j) => j.id.toUpperCase() === arg);

    if (!mine.length) {
      await say(sock, ctx.chatId, '📭 Nothing is scheduled in this chat.', quoted);
      return true;
    }
    if (!picked.length) {
      await say(
        sock,
        ctx.chatId,
        `❓ No job *${arg}* here. Send *.autopost list* to see the ids:\n\n` +
          mine.map((j) => `• ${j.id} — ${j.targets.map(targetLabel).join(' + ')} (${j.content.kind})`).join('\n'),
        quoted
      );
      return true;
    }

    if (action === 'pause') {
      if (action === 'pause' && !all) {
        // only pause what is actually running
      }
      const running = picked.filter((j) => j.active);
      running.forEach((j) => {
        j.active = false;
        j.paused = true;
        j.pausedAt = new Date().toISOString();
      });
      save();
      await say(
        sock,
        ctx.chatId,
        running.length
          ? `⏸ Paused ${running.map((j) => j.id).join(', ')}. Nothing will post until you send *.autopost resume <job>*.`
          : '⏸ Those jobs are already paused.',
        quoted
      );
      return true;
    }

    if (action === 'resume' || action === 'unpause') {
      const now = Date.now();
      const paused = picked.filter((j) => j.paused || !j.active);
      paused.forEach((j) => {
        j.active = true;
        j.paused = false;
        delete j.pausedAt;
        if (!j.nextAt || new Date(j.nextAt).getTime() <= now) {
          j.nextAt = new Date(now + (j.intervalMs || 86400000)).toISOString();
        }
      });
      save();
      await say(
        sock,
        ctx.chatId,
        paused.length
          ? `▶ Resumed ${paused
              .map((j) => `${j.id} (next ${fmtDateTime(j.nextAt)})`)
              .join(', ')}.`
          : '▶ Those jobs are already running.',
        quoted
      );
      return true;
    }

    if (action === 'show' || action === 'info') {
      const j = picked[0];
      const rep = j.endless
        ? `endless, every ${fmtInterval(j.intervalMs)}`
        : j.count === 1
          ? 'once'
          : `${j.count} times, every ${fmtInterval(j.intervalMs)}`;
      await say(
        sock,
        ctx.chatId,
        [
          `🆔 *${j.id}* — ${j.paused ? 'paused' : j.active ? 'running' : 'finished'}`,
          '',
          `📍 Where: ${j.targets.map(targetLabel).join(' + ')}`,
          `🕒 ${j.paused ? 'paused' : 'next ' + fmtDateTime(j.nextAt)}`,
          `🔁 Repeat: ${rep}`,
          `📝 Content: ${j.content.kind}${j.content.text ? ' — ' + j.content.text.slice(0, 60) : ''}`,
          `📊 ${j.endless ? 'endless' : `${j.sent || 0}/${j.count} sent`}`,
          j.lastResult ? `\nLast run: ${j.lastResult}` : '',
          '',
          'Edit with *.autopost edit ' + j.id + '*, cancel with *.autopost delete ' + j.id + '*.'
        ].join('\n'),
        quoted
      );
      return true;
    }

    // delete / remove / stop / off / cancel
    for (const j of picked) {
      if (j.content && j.content.file) {
        try { fs.unlinkSync(j.content.file); } catch (e) {}
      }
      state.jobs.splice(state.jobs.indexOf(j), 1);
    }
    save();
    await say(
      sock,
      ctx.chatId,
      `🗑️ Deleted ${picked.map((j) => j.id).join(', ')}. Its saved media was removed too.`,
      quoted
    );
    return true;
  }

  // ------------------------------------------------------------------- edit
  const edit = /^\.autopost\s+edit\s+(\S+)(?:\s+(content|text|when|next|repeat)(?:\s+([\s\S]+))?)?\s*$/i.exec(text);
  if (edit) {
    const id = edit[1].toUpperCase();
    const what = (edit[2] || '').toLowerCase();
    const value = (edit[3] || '').trim();
    const job = state.jobs.find((j) => j.chatId === ctx.chatId && j.id.toUpperCase() === id);

    if (!job) {
      const mine = state.jobs.filter((j) => j.chatId === ctx.chatId);
      await say(
        sock,
        ctx.chatId,
        `❓ No job *${id}* here.` +
          (mine.length ? '\n\n' + mine.map((j) => `• ${j.id} — ${j.targets.map(targetLabel).join(' + ')}`).join('\n') : ''),
        quoted
      );
      return true;
    }

    if (!what) {
      sessions.set(key, { step: 'where', data: {}, at: Date.now(), editJobId: job.id });
      await say(
        sock,
        ctx.chatId,
        `✏️ *Editing ${job.id}* — I will ask the same questions again and overwrite it.\n\n` +
          'For a quick single change instead:\n' +
          `• *.autopost edit ${job.id} when 21:30*\n` +
          `• *.autopost edit ${job.id} repeat 5 every 2h*\n` +
          `• *.autopost edit ${job.id} text <new text>*\n` +
          `• *.autopost edit ${job.id} content* (send a new photo/video next)\n\n` +
          'or send *.end autopost* to cancel.\n\n' + menuWhere(),
        quoted
      );
      return true;
    }

    if (what === 'content') {
      sessions.set(key, { step: 'content', data: {}, at: Date.now(), editJobId: job.id });
      await say(
        sock,
        ctx.chatId,
        `📝 Send the new content for *${job.id}* — text, photo, video, audio or sticker.\n_Send_ *.end autopost* _to cancel._`,
        quoted
      );
      return true;
    }

    if (what === 'text') {
      if (!value) {
        await say(sock, ctx.chatId, `Send it like: *.autopost edit ${job.id} text Hello everyone*`, quoted);
        return true;
      }
      if (job.content && job.content.file) {
        try { fs.unlinkSync(job.content.file); } catch (e) {}
      }
      job.content = { kind: 'text', text: value };
      save();
      await say(sock, ctx.chatId, `✅ Content of *${job.id}* replaced with text.`, quoted);
      return true;
    }

    if (what === 'when' || what === 'next') {
      const when = parseWhen(value);
      if (!when) {
        await say(sock, ctx.chatId, '❌ I did not understand that time. Try *21:30*, *8:30pm*, *in 30* or *tomorrow 09:00*.', quoted);
        return true;
      }
      job.nextAt = when.toISOString();
      job.active = true;
      job.paused = false;
      save();
      await say(sock, ctx.chatId, `✅ *${job.id}* will next run ${fmtDateTime(job.nextAt)}.`, quoted);
      return true;
    }

    if (what === 'repeat') {
      const rep = parseRepeat(value, job);
      if (!rep) {
        await say(sock, ctx.chatId, '❌ I did not understand that repeat. Try *1*, *7d*, *5 every 2h*, *3h*, *every 3h* or *endless*.', quoted);
        return true;
      }
      job.intervalMs = rep.intervalMs || job.intervalMs || 86400000;
      job.count = rep.endless ? null : rep.count;
      job.endless = !!rep.endless;
      job.sent = 0;
      job.active = true;
      job.paused = false;
      save();
      await say(
        sock,
        ctx.chatId,
        `✅ *${job.id}* now repeats: ${job.endless ? `endless, every ${fmtInterval(job.intervalMs)}` : `${job.count} time(s), every ${fmtInterval(job.intervalMs)}`}.\nCounter reset to 0.`,
        quoted
      );
      return true;
    }

    await say(sock, ctx.chatId, '❓ Unknown change. Use *content*, *text*, *when* or *repeat*.', quoted);
    return true;
  }

  if (/^\.autopost\s+(stop|off|cancel)$/i.test(text)) {
    const mine = state.jobs.filter((j) => j.chatId === ctx.chatId && j.active);
    mine.forEach((j) => {
      j.active = false;
      j.nextAt = null;
      if (j.content && j.content.file) {
        try { fs.unlinkSync(j.content.file); } catch (e) {}
      }
    });
    save();
    sessions.delete(key);
    await say(
      sock,
      ctx.chatId,
      mine.length ? `🛑 Stopped ${mine.length} autopost job${mine.length === 1 ? '' : 's'} in this chat.` : '📭 Nothing was scheduled here.',
      quoted
    );
    return true;
  }

  if (!session) return false;

  // --------------------------------------------- inside the wizard, step by step
  // A dot-command that is not .end autopost should not be eaten as an answer.
  if (text.startsWith('.') && !/^\.end\s*autopost$/i.test(text)) {
    await say(
      sock,
      ctx.chatId,
      '⚠️ You are in the middle of *.autopost*. Answer the question, or send *.end autopost* to cancel first.',
      quoted
    );
    return true;
  }

  if (session.step === 'where') {
    const picked = [...new Set((text.match(/[1-3]/g) || []).map(Number))].sort();
    if (!picked.length) {
      await say(sock, ctx.chatId, '❓ Reply *1* (group), *2* (status), *3* (channel) — or several like *1,2,3*.', quoted);
      return true;
    }
    const map = { 1: 'group', 2: 'status', 3: 'channel' };
    const kinds = picked.map((n) => map[n]);

    // Group / channel are not one fixed chat: list them so the owner can pick
    // exactly where the post should go.
    const list = [];
    let note = '';

    if (kinds.includes('group')) {
      const groups = await listGroups(sock);
      if (groups.length) list.push(...groups);
      else note += '\n\nℹ️ I am not in any group yet, so group was left out.';
    }
    if (kinds.includes('channel')) {
      const channels = await listChannels(sock);
      if (channels.length) list.push(...channels);
      else note += '\n\nℹ️ I could not find any channel, so channel was left out.';
    }

    const fixed = kinds.includes('status') ? [{ kind: 'status', jid: null, name: 'Status' }] : [];

    if (!list.length && !fixed.length) {
      await say(sock, ctx.chatId, '❓ Nothing to post to was found.' + note + '\n\nSend *.end autopost* to cancel, or reply *2* for status.', quoted);
      return true;
    }

    session.data.fixed = fixed;
    session.data.pending = { list, page: 0, note };

    if (!list.length) {
      // Only status was asked for — nothing to pick.
      session.data.targets = fixed;

      // "edit → where" stops here instead of re-asking the whole wizard
      if (session.editJobId && session.editOnly === 'targets') {
        const job = state.jobs.find((j) => j.id === session.editJobId);
        if (job) {
          job.targets = fixed;
          save();
          sessions.delete(key);
          await say(
            sock,
            ctx.chatId,
            `✅ *${job.id}* now posts to *${job.targets.map(targetLabel).join(', ')}*. The schedule and content are unchanged.`,
            quoted
          );
          return true;
        }
      }

      session.step = 'when';
      await say(sock, ctx.chatId, `✅ Where: *Status*${note}\n\n${menuWhen()}`, quoted);
      return true;
    }

    session.step = 'pick';
    await say(sock, ctx.chatId, (note ? note + '\n\n' : '') + listMenu(session), quoted);
    return true;
  }

  if (session.step === 'pick') {
    const pending = session.data.pending || { list: [], page: 0 };

    if (/^(more|next|page|\+)$/i.test(text)) {
      const totalPages = Math.max(1, Math.ceil(pending.list.length / PAGE_SIZE));
      pending.page = (pending.page + 1) % totalPages;
      session.data.pending = pending;
      await say(sock, ctx.chatId, listMenu(session), quoted);
      return true;
    }

    const pickedIdx = [];

    // "here" -> the group this command was sent from
    if (/^(here|this|hii|chat hii)$/i.test(text)) {
      const here = pending.list.findIndex((x) => x.jid && x.jid === ctx.chatId);
      if (here >= 0) {
        pickedIdx.push(here);
      } else {
        const groups = await listGroups(sock);
        const g = groups.find((x) => x.jid === ctx.chatId);
        if (g) {
          pending.list.push(g);
          pickedIdx.push(pending.list.length - 1);
        } else {
          await say(sock, ctx.chatId, '❓ This chat is not in the list. Reply with a number or a name instead.', quoted);
          return true;
        }
      }
    } else if (/^(all|every|zote)$/i.test(text)) {
      pending.list.forEach((_, i) => pickedIdx.push(i));
    } else if (/[a-z@]/i.test(text) && !/^(more|next|page|\+)$/i.test(text)) {
      // typed a name / mention instead of numbers
      const queries = text
        .split(/[,;]+/)
        .map((v) => v.trim())
        .filter(Boolean);
      const ambiguous = [];
      const missing = [];

      for (const q of queries) {
        const hits = matchByName(pending.list, q);
        if (hits.length === 1) pickedIdx.push(hits[0]);
        else if (hits.length > 1) ambiguous.push({ q, hits });
        else missing.push(q);
      }

      if (ambiguous.length || missing.length) {
        const parts = ['🔎 *I need one more detail*', ''];
        for (const a of ambiguous) {
          parts.push(`*${a.q}* matches ${a.hits.length} places — reply with the number:`);
          parts.push(numbered(pending.list, a.hits));
          parts.push('');
        }
        for (const q of missing) {
          const near = pending.list
            .map((item, i) => ({ i, score: commonScore(nameKey(item.name), nameKey(q)) }))
            .filter((x) => x.score >= 0.45)
            .sort((a, b) => b.score - a.score)
            .slice(0, 5)
            .map((x) => x.i);
          parts.push(`❓ Nothing matched *${q}*.`);
          if (near.length) parts.push('Closest:\n' + numbered(pending.list, near));
          parts.push('');
        }
        parts.push('Send a number, an exact name, or *all*.');
        await say(sock, ctx.chatId, parts.join('\n'), quoted);
        return true;
      }
    } else {
      // "1,4", "1 4", "2-5"
      for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
        const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
        if (range) {
          const a = parseInt(range[1], 10);
          const b = parseInt(range[2], 10);
          for (let n = Math.min(a, b); n <= Math.max(a, b); n++) pickedIdx.push(n - 1);
          continue;
        }
        const n = parseInt(part.replace(/[^0-9]/g, ''), 10);
        if (Number.isFinite(n) && n > 0) pickedIdx.push(n - 1);
      }
    }

    const unique = [...new Set(pickedIdx)].filter((i) => i >= 0 && i < pending.list.length);
    if (!unique.length) {
      await say(
        sock,
        ctx.chatId,
        `❓ Pick from the list: *1*, *3*, *1,4*, *2-5* or *all*.\n\n${listMenu(session)}`,
        quoted
      );
      return true;
    }

    const chosen = unique.map((i) => pending.list[i]);

    const blocked = chosen.filter((c) => c.kind === 'channel' && c.canPost === false && c.role);
    if (blocked.length) {
      await say(
        sock,
        ctx.chatId,
        '❌ I cannot post to ' +
          blocked.map((b) => `*${b.name}*`).join(', ') +
          (blocked.length === 1 ? ' — I am' : ' — I am') +
          ' only a subscriber there, and WhatsApp silently drops anything a non-admin sends.\n\n' +
          '👉 Open the channel → *Channel info → Admins* and add this number (' +
          (String(settings.ownerNumber || '').replace(/\D/g, '') || 'this bot') +
          ') as an admin, then run *.autopost* again.\n\n' +
          'You can also pick a group or status instead:',
        quoted
      );
      await say(sock, ctx.chatId, listMenu(session), quoted);
      return true;
    }

    session.data.targets = [...(session.data.fixed || []), ...chosen];

    // "edit → where" only changes the destinations, not the rest of the job
    if (session.editJobId && session.editOnly === 'targets') {
      const job = state.jobs.find((j) => j.id === session.editJobId);
      if (job) {
        job.targets = session.data.targets;
        save();
        sessions.delete(key);
        await say(
          sock,
          ctx.chatId,
          `✅ *${job.id}* now posts to *${job.targets.map(targetLabel).join(', ')}*. The schedule and content are unchanged.`,
          quoted
        );
        return true;
      }
    }

    session.step = 'when';

    const names = session.data.targets.map(targetLabel).join(', ');
    await say(
      sock,
      ctx.chatId,
      `✅ Where: *${names}*${pending.note || ''}\n\n${menuWhen()}`,
      quoted
    );
    return true;
  }

  if (session.step === 'when') {
    const when = parseWhen(text);
    if (!when) {
      await say(sock, ctx.chatId, '❓ I could not read that time. Try *20:30*, *8:30pm*, *in 30*, *in 2h* or *now*.', quoted);
      return true;
    }
    session.data.when = when;
    session.step = 'repeat';
    await say(sock, ctx.chatId, `✅ First post: *${fmtDateTime(when)}*\n\n${menuRepeat()}`, quoted);
    return true;
  }

  if (session.step === 'repeat') {
    const repeat = parseRepeat(text);
    if (!repeat) {
      await say(sock, ctx.chatId, '❓ Try *1*, *repeat*, *7d*, *5 every 2h*, *every 6h* or *3d every 6h*.', quoted);
      return true;
    }
    session.data.repeat = repeat;
    session.step = 'content';
    await say(sock, ctx.chatId, `✅ Repeat: *${repeat.label}*\n\n${menuContent()}`, quoted);
    return true;
  }

  if (session.step === 'content') {
    const info = mediaInfo(message);

    if (info) {
      const jobId = `AP${Date.now().toString().slice(-6)}`;
      try {
        const file = await downloadTo(sock, message, jobId, info);
        session.data.content = {
          kind: info.kind,
          file,
          mimetype: info.mimetype,
          fileName: info.node.fileName || path.basename(file),
          text: (info.node.caption || '').trim()
        };
      } catch (err) {
        await say(sock, ctx.chatId, `❌ I could not save that media (${err.message}). Send it again, or send text instead.`, quoted);
        return true;
      }
    } else if (text) {
      session.data.content = { kind: 'text', text };
    } else {
      await say(sock, ctx.chatId, '❓ Send the text, or a photo/video/audio/sticker.', quoted);
      return true;
    }

    sessions.delete(key);
    await finish(sock, ctx.chatId, quoted, session);
    return true;
  }

  // Unknown step — start over rather than getting stuck
  sessions.delete(key);
  await say(sock, ctx.chatId, '⚠️ That setup got out of sync, so I cleared it. Send *.autopost* to start again.', quoted);
  return true;
}

/**
 * Called from main.js for every incoming message.
 * Returns true when the message was consumed by the wizard.
 */
async function handle(sock, message, ctx) {
  const text = (ctx.rawText || '').trim();
  const looksLikeAutopost = /^\.autopost\b/i.test(text);
  const isEnd = /^\.end\s*autopost$/i.test(text);
  const inSession = isActive(ctx.chatId, ctx.senderId);

  if (!looksLikeAutopost && !isEnd && !inSession) return false;

  // Owner-only: posting to status/channel is far too powerful for anyone else.
  if (!ctx.isOwner) {
    if (looksLikeAutopost || isEnd) {
      await say(sock, ctx.chatId, '❌ *.autopost* is owner-only.', message);
      return true;
    }
    return false;
  }

  return step(sock, message, ctx);
}

module.exports = {
  handle,
  isActive,
  startScheduler,
  // exported for tests
  parseWhen,
  parseRepeat,
  parseDuration,
  _state: () => state
};

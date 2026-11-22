/**
 * .dp — profile picture manager with auto-rotation.
 *
 *   .dp                    open the menu
 *   1  Add a DP            send a photo, it is saved to the library
 *   2  Change now          pick one from the library and set it right away
 *   3  Auto-rotate         every N hours WhatsApp gets a new picture from the
 *                          library, picked in order
 *   4  Manage DPs          list → pick → set now / rename / delete
 *   5  Remove my DP        clears the current profile picture
 *
 *   .end dp                abort at ANY step
 *
 * Direct one-liners (same thing without the menu):
 *   .dp list · .dp now 2 · .dp rename 2 Team logo · .dp delete 2
 *   .dp auto 6h | 12h | 24h | off · .dp remove · .dp add
 *
 * Owner only. Pictures live in data/dp-media, state in data/dp.json, so the
 * library and the rotation survive a restart.
 */
const fs = require('fs');
const path = require('path');
const settings = require('../settings.js');

let downloadMediaMessage = null;
try {
  ({ downloadMediaMessage } = require('@whiskeysockets/baileys'));
} catch (err) {
  console.error('[dp] baileys media helper unavailable:', err.message);
}

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'dp.json');
const MEDIA_DIR = path.join(DATA_DIR, 'dp-media');

const SESSION_TTL_MS = 10 * 60 * 1000;
const TICK_MS = 30 * 1000;

let state = { pics: [], current: null, auto: { enabled: false, intervalMs: 6 * 3600 * 1000, nextAt: null } };
const sessions = new Map();

// ------------------------------------------------------------------ storage
function ensureDirs() {
  for (const dir of [DATA_DIR, MEDIA_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function load() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      state = {
        pics: Array.isArray(raw.pics) ? raw.pics : [],
        current: raw.current || null,
        auto: {
          enabled: !!(raw.auto && raw.auto.enabled),
          intervalMs: (raw.auto && Number(raw.auto.intervalMs)) || 6 * 3600 * 1000,
          nextAt: (raw.auto && raw.auto.nextAt) || null
        }
      };
    }
  } catch (err) {
    console.error('[dp] could not read state:', err.message);
    state = { pics: [], current: null, auto: { enabled: false, intervalMs: 6 * 3600 * 1000, nextAt: null } };
  }
}

let loaded = false;

function ensureLoaded() {
  if (!loaded) {
    loaded = true;
    load();
  }
}

function save() {
  try {
    ensureDirs();
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('[dp] could not save state:', err.message);
  }
}

// ------------------------------------------------------------------ helpers
function sessionKey(chatId, senderId) {
  return `${chatId}:${senderId}`;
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

async function say(sock, chatId, text, quoted) {
  try {
    await sock.sendMessage(chatId, { text }, quoted ? { quoted } : undefined);
  } catch (err) {
    console.error('[dp] send failed:', err.message);
  }
}

function fmtInterval(ms) {
  const mins = ms / 60000;
  if (mins < 60) return `${round(mins)} minute${round(mins) === 1 ? '' : 's'}`;
  const hours = ms / 3600000;
  if (hours < 48) return `${round(hours)} hour${round(hours) === 1 ? '' : 's'}`;
  const days = ms / 86400000;
  return `${round(days)} day${round(days) === 1 ? '' : 's'}`;
}

function round(n) {
  return Math.round(n * 100) / 100;
}

function fmtWhen(iso) {
  if (!iso) return 'not scheduled';
  const d = new Date(iso);
  return d.toLocaleString('en-GB', {
    timeZone: 'Africa/Kampala',
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function ownJid(sock) {
  const me = sock?.user?.id;
  if (me && String(me).includes('@s.whatsapp.net')) return me;
  const owner = String(settings.ownerNumber || '').replace(/\D/g, '');
  return owner ? `${owner}@s.whatsapp.net` : null;
}

function picLabel(pic, index) {
  const mark = state.current === pic.id ? ' ✅ current' : '';
  const used = pic.lastUsedAt ? ` · used ${fmtWhen(pic.lastUsedAt)}` : '';
  return `${index + 1}. *${pic.name}*${mark}${used}`;
}

function listMenu(pics) {
  return [
    '🖼 *YOUR PROFILE PICTURES*',
    '',
    pics.map((p, i) => picLabel(p, i)).join('\n'),
    '',
    'Reply with the *number* of a picture to manage it.',
    '',
    '_Send_ *.end dp* _to stop here._'
  ].join('\n');
}

function itemMenu(pic) {
  return [
    `🖼 *${pic.name}*${state.current === pic.id ? ' — ✅ current' : ''}`,
    pic.lastUsedAt ? `Last used: ${fmtWhen(pic.lastUsedAt)}` : 'Never used',
    '',
    '1️⃣ *Set now* — make this my profile picture',
    '2️⃣ *Rename*',
    '3️⃣ *Delete*',
    '4️⃣ *Back*',
    '',
    'Reply with *1*–*4*.'
  ].join('\n');
}

function mainMenu() {
  const count = state.pics.length;
  const auto = state.auto.enabled
    ? `on · every ${fmtInterval(state.auto.intervalMs)} · next ${fmtWhen(state.auto.nextAt)}`
    : 'off';
  return [
    '🖼 *PROFILE PICTURE*',
    '',
    `Saved: *${count}* picture${count === 1 ? '' : 's'} · auto-rotate: *${auto}*`,
    '',
    '1️⃣ *Add a DP* — send a photo, I save it',
    '2️⃣ *Change now* — pick one and set it',
    '3️⃣ *Auto-rotate* — I ask you how often (mins / hrs / days)',
    count ? '4️⃣ *Manage DPs* — list, rename, delete, set current' : '',
    '5️⃣ *Remove my DP* — clear the picture',
    '0️⃣ *Close*',
    '',
    'Reply with a number.',
    '',
    '_Send_ *.end dp* _to close._'
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function autoPrompt() {
  const now = state.auto.enabled
    ? `Right now: *on, every ${fmtInterval(state.auto.intervalMs)}* (next ${fmtWhen(state.auto.nextAt)})`
    : 'Right now: *off*';
  return [
    '🔁 *HOW OFTEN SHOULD I ROTATE?*',
    '',
    now,
    '',
    'Type the interval yourself — minutes, hours or days:',
    '  • *30m* → every 30 minutes',
    '  • *6h* → every 6 hours',
    '  • *2d* → every 2 days',
    '  • *1.5h*, *90m*, *3d* — decimals work too',
    '',
    'Type *off* to stop rotating.',
    '',
    '_Minimum 1 minute, maximum 30 days. Send_ *.end dp* _to close._'
  ].join('\n');
}

// --------------------------------------------------------------- apply a DP
async function applyDp(sock, pic) {
  const jid = ownJid(sock);
  if (!jid) throw new Error('I do not know my own number yet — try again once connected');
  if (typeof sock.updateProfilePicture !== 'function') throw new Error('this WhatsApp library cannot change profile pictures');
  if (!fs.existsSync(pic.file)) throw new Error('the saved file is missing');

  await sock.updateProfilePicture(jid, { url: pic.file });

  pic.lastUsedAt = new Date().toISOString();
  pic.uses = (pic.uses || 0) + 1;
  state.current = pic.id;
  save();
  return pic;
}

function nextPic() {
  if (!state.pics.length) return null;
  if (!state.current) return state.pics[0];
  const idx = state.pics.findIndex((p) => p.id === state.current);
  return state.pics[(idx + 1) % state.pics.length];
}

// ------------------------------------------------------------- media intake
function mediaInfo(message) {
  const m = message.message || {};
  const wrapped =
    m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m;
  if (wrapped.imageMessage) return { kind: 'image', node: wrapped.imageMessage, ext: 'jpg', mimetype: wrapped.imageMessage.mimetype || 'image/jpeg' };
  if (wrapped.stickerMessage) return { kind: 'sticker', node: wrapped.stickerMessage, ext: 'webp', mimetype: 'image/webp' };
  if (wrapped.documentMessage && String(wrapped.documentMessage.mimetype || '').startsWith('image/')) {
    return { kind: 'document', node: wrapped.documentMessage, ext: 'jpg', mimetype: wrapped.documentMessage.mimetype };
  }
  return null;
}

async function saveIncoming(sock, message, info) {
  if (!downloadMediaMessage) throw new Error('media download helper missing');
  const buffer = await downloadMediaMessage(message, 'buffer', {}, {
    logger: { info() {}, error() {}, warn() {}, debug() {}, trace() {}, child() { return this; } },
    reuploadRequest: sock.updateMediaMessage
  });
  if (!buffer || !buffer.length) throw new Error('could not download that photo');
  ensureDirs();
  const id = `DP${Date.now().toString().slice(-6)}`;
  const file = path.join(MEDIA_DIR, `${id}.${info.ext}`);
  fs.writeFileSync(file, buffer);
  return { id, file };
}

function addPic({ id, file, name }) {
  const pic = {
    id,
    file,
    name: name || `DP ${state.pics.length + 1}`,
    addedAt: new Date().toISOString(),
    lastUsedAt: null,
    uses: 0
  };
  state.pics.push(pic);
  save();
  return pic;
}

function deletePic(pic) {
  try { fs.unlinkSync(pic.file); } catch (e) {}
  state.pics.splice(state.pics.indexOf(pic), 1);
  if (state.current === pic.id) state.current = null;
  if (!state.pics.length) {
    state.auto.enabled = false;
    state.auto.nextAt = null;
  }
  save();
}

// ------------------------------------------------------------------- wizard
async function startMenu(sock, ctx, quoted, key) {
  sessions.set(key, { step: 'menu', at: Date.now() });
  await say(sock, ctx.chatId, mainMenu(), quoted);
}

async function step(sock, message, ctx) {
  const key = sessionKey(ctx.chatId, ctx.senderId);
  const session = sessions.get(key);
  const text = (ctx.rawText || '').trim();
  const quoted = message;

  if (session) session.at = Date.now();

  // ------------------------------------------------------------------ cancel
  if (/^\.end\s*dp$/i.test(text)) {
    sessions.delete(key);
    await say(sock, ctx.chatId, '🛑 Profile picture setup closed.', quoted);
    return true;
  }

  // Any explicit .dp command wins over the open menu.
  if (/^\.dp\s+\S/i.test(text) && sessions.has(key)) {
    sessions.delete(key);
    session.step = 'none';
  }

  // ------------------------------------------------------------- entry points
  if (/^\.dp\s*$/i.test(text)) {
    if (isActive(ctx.chatId, ctx.senderId)) {
      await say(sock, ctx.chatId, '⚠️ The menu is already open — reply with a number, or send *.end dp*.', quoted);
      return true;
    }
    await startMenu(sock, ctx, quoted, key);
    return true;
  }

  const cmd = /^\.dp\s+(list|now|set|rename|delete|del|remove|auto|add)(?:\s+([\s\S]+))?$/i.exec(text);
  if (cmd) {
    const action = cmd[1].toLowerCase();
    const arg = (cmd[2] || '').trim();

    if (action === 'list') {
      if (!state.pics.length) {
        await say(sock, ctx.chatId, '📭 No saved profile pictures yet. Send *.dp add* and then a photo.', quoted);
        return true;
      }
      sessions.set(key, { step: 'manage', at: Date.now() });
      await say(sock, ctx.chatId, listMenu(state.pics), quoted);
      return true;
    }

    if (action === 'add') {
      sessions.set(key, { step: 'add', at: Date.now() });
      await say(sock, ctx.chatId, '📤 Send me the *photo* to save as a profile picture. It is stored on the bot, nothing changes yet.', quoted);
      return true;
    }

    if (action === 'now' || action === 'set') {
      const n = parseInt(arg, 10);
      const pic = Number.isFinite(n) ? state.pics[n - 1] : state.pics.find((p) => p.name.toLowerCase() === arg.toLowerCase());
      if (!pic) {
        await say(sock, ctx.chatId, arg ? `❓ No picture matching *${arg}*. Send *.dp list* to see them.` : `Send it like *.dp now 1* — or *.dp* for the menu.`, quoted);
        return true;
      }
      try {
        await applyDp(sock, pic);
        await say(sock, ctx.chatId, `✅ Profile picture changed to *${pic.name}*.`, quoted);
      } catch (err) {
        await say(sock, ctx.chatId, `❌ Could not change it: ${err.message}`, quoted);
      }
      return true;
    }

    if (action === 'rename') {
      const m = /^(\d+)\s+([\s\S]+)$/.exec(arg);
      const pic = m ? state.pics[parseInt(m[1], 10) - 1] : null;
      if (!pic) {
        await say(sock, ctx.chatId, 'Send it like *.dp rename 2 Team logo*', quoted);
        return true;
      }
      pic.name = m[2].trim().slice(0, 40);
      save();
      await say(sock, ctx.chatId, `✅ Renamed to *${pic.name}*.`, quoted);
      return true;
    }

    if (action === 'delete' || action === 'del') {
      const n = parseInt(arg, 10);
      const pic = state.pics[n - 1];
      if (!pic) {
        await say(sock, ctx.chatId, 'Send it like *.dp delete 2* — *.dp list* shows the numbers.', quoted);
        return true;
      }
      deletePic(pic);
      await say(sock, ctx.chatId, `🗑️ Deleted *${pic.name}*. ${state.pics.length} left.`, quoted);
      return true;
    }

    if (action === 'remove') {
      try {
        const jid = ownJid(sock);
        await sock.removeProfilePicture(jid);
        state.current = null;
        save();
        await say(sock, ctx.chatId, '🧽 Profile picture removed.', quoted);
      } catch (err) {
        await say(sock, ctx.chatId, `❌ Could not remove it: ${err.message}`, quoted);
      }
      return true;
    }

    if (action === 'auto') {
      if (!state.pics.length) {
        await say(sock, ctx.chatId, '📭 Add at least one picture first: *.dp add*.', quoted);
        return true;
      }
      if (/^off$/i.test(arg)) {
        state.auto.enabled = false;
        state.auto.nextAt = null;
        save();
        await say(sock, ctx.chatId, '⏹ Auto-rotate off.', quoted);
        return true;
      }
      const ms = parseInterval(arg);
      if (!ms) {
        sessions.set(key, { step: 'auto', at: Date.now() });
        await say(sock, ctx.chatId, autoPrompt(), quoted);
        return true;
      }
      enableAuto(ms);
      await say(sock, ctx.chatId, `🔁 Auto-rotate on — a new picture every ${fmtInterval(ms)}. Next: ${fmtWhen(state.auto.nextAt)}.`, quoted);
      return true;
    }
  }

  if (!session) return false;

  // ------------------------------------------------------------------- menu
  if (session.step === 'menu') {
    switch (text.replace(/[^0-9]/g, '')) {
      case '1':
        session.step = 'add';
        await say(sock, ctx.chatId, '📤 Send me the *photo* to save as a profile picture.', quoted);
        return true;
      case '2':
        if (!state.pics.length) {
          await say(sock, ctx.chatId, '📭 Nothing saved yet — send *.dp add* and then a photo.', quoted);
          return true;
        }
        session.step = 'pick';
        await say(
          sock,
          ctx.chatId,
          '🖼 *Which one should I set?*\n\n' + state.pics.map((p, i) => picLabel(p, i)).join('\n') + '\n\nReply with a number.',
          quoted
        );
        return true;
      case '3':
        if (!state.pics.length) {
          await say(sock, ctx.chatId, '📭 Add a picture first: *.dp add*.', quoted);
          return true;
        }
        session.step = 'auto';
        await say(sock, ctx.chatId, autoPrompt(), quoted);
        return true;
      case '4':
        if (!state.pics.length) {
          await say(sock, ctx.chatId, '📭 Nothing saved yet — send *.dp add* and then a photo.', quoted);
          return true;
        }
        session.step = 'manage';
        await say(sock, ctx.chatId, listMenu(state.pics), quoted);
        return true;
      case '5':
        try {
          await sock.removeProfilePicture(ownJid(sock));
          state.current = null;
          save();
          await say(sock, ctx.chatId, '🧽 Profile picture removed.', quoted);
        } catch (err) {
          await say(sock, ctx.chatId, `❌ Could not remove it: ${err.message}`, quoted);
        }
        sessions.delete(key);
        return true;
      case '0':
        sessions.delete(key);
        await say(sock, ctx.chatId, '✅ Closed.', quoted);
        return true;
      default:
        await say(sock, ctx.chatId, '❓ Reply with a number.\n\n' + mainMenu(), quoted);
        return true;
    }
  }

  // --------------------------------------------------------------- add photo
  if (session.step === 'add') {
    const info = mediaInfo(message);
    if (!info) {
      if (/^cancel$/i.test(text)) {
        sessions.delete(key);
        await say(sock, ctx.chatId, '🛑 Cancelled.', quoted);
        return true;
      }
      await say(sock, ctx.chatId, '❓ Send a *photo* (image), or *.end dp* to cancel.', quoted);
      return true;
    }
    try {
      const { id, file } = await saveIncoming(sock, message, info);
      const pic = addPic({ id, file, name: `DP ${state.pics.length + 1}` });
      session.step = 'menu';
      await say(
        sock,
        ctx.chatId,
        `✅ Saved as *${pic.name}* — ${state.pics.length} picture${state.pics.length === 1 ? '' : 's'} in the library.\n\n` + mainMenu(),
        quoted
      );
    } catch (err) {
      await say(sock, ctx.chatId, `❌ I could not save that photo (${err.message}). Send it again, or *.end dp*.`, quoted);
    }
    return true;
  }

  // ------------------------------------------------------- pick one to apply
  if (session.step === 'pick') {
    const n = parseInt(text.replace(/[^0-9]/g, ''), 10);
    const pic = state.pics[n - 1];
    if (!pic) {
      await say(sock, ctx.chatId, `❓ Pick a number between 1 and ${state.pics.length}.`, quoted);
      return true;
    }
    try {
      await applyDp(sock, pic);
      session.step = 'menu';
      await say(sock, ctx.chatId, `✅ Profile picture changed to *${pic.name}*.\n\n` + mainMenu(), quoted);
    } catch (err) {
      await say(sock, ctx.chatId, `❌ Could not change it: ${err.message}`, quoted);
    }
    return true;
  }

  // ------------------------------------------------------ manage the library
  if (session.step === 'manage') {
    if (/^(back|menu)$/i.test(text)) {
      session.step = 'menu';
      await say(sock, ctx.chatId, mainMenu(), quoted);
      return true;
    }
    const n = parseInt(text.replace(/[^0-9]/g, ''), 10);
    const pic = state.pics[n - 1];
    if (!pic) {
      await say(sock, ctx.chatId, `❓ Pick a number between 1 and ${state.pics.length}.`, quoted);
      return true;
    }
    session.picId = pic.id;
    session.step = 'item';
    await say(sock, ctx.chatId, itemMenu(pic), quoted);
    return true;
  }

  // ---------------------------------------------------------- one picture
  if (session.step === 'item') {
    const pic = state.pics.find((p) => p.id === session.picId);
    if (!pic) {
      sessions.delete(key);
      await say(sock, ctx.chatId, '❓ That picture is gone.', quoted);
      return true;
    }
    switch (text.replace(/[^0-9]/g, '')) {
      case '1':
        try {
          await applyDp(sock, pic);
          await say(sock, ctx.chatId, `✅ Profile picture changed to *${pic.name}*.\n\n` + itemMenu(pic), quoted);
        } catch (err) {
          await say(sock, ctx.chatId, `❌ Could not change it: ${err.message}`, quoted);
        }
        return true;
      case '2':
        session.step = 'rename';
        await say(sock, ctx.chatId, `✏️ Send the new name for *${pic.name}*.`, quoted);
        return true;
      case '3':
        deletePic(pic);
        session.step = 'menu';
        await say(sock, ctx.chatId, `🗑️ Deleted *${pic.name}*.\n\n` + mainMenu(), quoted);
        return true;
      case '4':
        session.step = 'manage';
        await say(sock, ctx.chatId, state.pics.length ? listMenu(state.pics) : mainMenu(), quoted);
        return true;
      default:
        await say(sock, ctx.chatId, '❓ Reply *1*–*4*.\n\n' + itemMenu(pic), quoted);
        return true;
    }
  }

  // --------------------------------------------------------------- rename
  if (session.step === 'rename') {
    const pic = state.pics.find((p) => p.id === session.picId);
    if (!pic) {
      sessions.delete(key);
      return true;
    }
    if (!text) {
      await say(sock, ctx.chatId, '❓ Send the new name.', quoted);
      return true;
    }
    pic.name = text.slice(0, 40);
    save();
    session.step = 'item';
    await say(sock, ctx.chatId, `✅ Renamed.\n\n` + itemMenu(pic), quoted);
    return true;
  }

  // ------------------------------------------------------------ auto-rotate
  if (session.step === 'auto') {
    if (/^(off|stop|never|none|no)$/i.test(text)) {
      state.auto.enabled = false;
      state.auto.nextAt = null;
      save();
      session.step = 'menu';
      await say(sock, ctx.chatId, '⏹ Auto-rotate off.\n\n' + mainMenu(), quoted);
      return true;
    }
    const ms = parseInterval(text);
    if (!ms) {
      await say(sock, ctx.chatId, '❓ I did not catch that.\n\n' + autoPrompt(), quoted);
      return true;
    }
    if (!state.pics.length) {
      sessions.delete(key);
      await say(sock, ctx.chatId, '📭 Add a picture first: *.dp add*.', quoted);
      return true;
    }
    enableAuto(ms);
    session.step = 'menu';
    await say(
      sock,
      ctx.chatId,
      `🔁 Auto-rotate on — new picture every *${fmtInterval(ms)}*.\nNext change: ${fmtWhen(state.auto.nextAt)}.\n\n` + mainMenu(),
      quoted
    );
    return true;
  }

  return false;
}

function parseInterval(text) {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw) return null;
  const cleaned = raw.replace(/^every\s+/, '');
  const m = /^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|d|day|days|m|min|mins|minute|minutes)?$/.exec(cleaned);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2] || 'h';
  const ms = /^(h|hr|hrs|hour|hours)$/.test(unit)
    ? n * 3600000
    : /^(d|day|days)$/.test(unit)
      ? n * 86400000
      : n * 60000; // minutes
  if (ms < 60 * 1000 || ms > 30 * 86400000) return null;
  return Math.round(ms);
}

function enableAuto(ms) {
  state.auto.enabled = true;
  state.auto.intervalMs = ms;
  state.auto.nextAt = new Date(Date.now() + ms).toISOString();
  save();
}

// ------------------------------------------------------------------ public
async function handle(sock, message, ctx) {
  ensureLoaded();
  const text = (ctx.rawText || '').trim();
  const looksLikeDp = /^\.dp\b/i.test(text);
  const isEnd = /^\.end\s*dp$/i.test(text);
  const inSession = isActive(ctx.chatId, ctx.senderId);

  if (!looksLikeDp && !isEnd && !inSession) return false;

  if (!ctx.isOwner) {
    if (looksLikeDp || isEnd) {
      await say(sock, ctx.chatId, '❌ *.dp* is owner-only.', message);
      return true;
    }
    return false;
  }

  return step(sock, message, ctx);
}

function startScheduler(getSock) {
  if (startScheduler.__started) return;
  startScheduler.__started = true;
  ensureLoaded();

  setInterval(async () => {
    for (const [key, s] of sessions) {
      if (Date.now() - s.at > SESSION_TTL_MS) sessions.delete(key);
    }

    if (!state.auto.enabled || !state.pics.length) return;
    if (!state.auto.nextAt || new Date(state.auto.nextAt).getTime() > Date.now()) return;

    const sock = typeof getSock === 'function' ? getSock() : null;
    if (!sock) return;

    const pic = nextPic();
    if (!pic) return;
    try {
      await applyDp(sock, pic);
      state.auto.nextAt = new Date(Date.now() + state.auto.intervalMs).toISOString();
      save();
      console.log(`[dp] auto-rotated to "${pic.name}" — next ${state.auto.nextAt}`);
    } catch (err) {
      console.error('[dp] auto-rotate failed:', err.message);
      state.auto.nextAt = new Date(Date.now() + 15 * 60000).toISOString();
      save();
    }
  }, TICK_MS);
}

module.exports = {
  handle,
  isActive,
  startScheduler,
  parseInterval,
  _state: () => state,
  _sessions: sessions
};

/**
 * .autosave — save every new number that messages the bot into the account's
 * WhatsApp contact list, using the name that person uses on WhatsApp.
 *
 * How WhatsApp actually works (this is why v1 "did nothing" for some people):
 *   • A contact write is an app-state patch (contactAction, collection
 *     critical_unblock_low) — the same write WhatsApp Web does when you add a
 *     contact.
 *   • fullName/firstName give the name. pnJid (phone-number jid) and lidJid
 *     are what let WhatsApp show that name instead of "~number"; a contact
 *     saved without the LID is shown as a number by current clients.
 *   • saveOnPrimaryAddressbook: true asks the phone to also copy it into the
 *     phone's own address book. That copy only happens if WhatsApp on that
 *     phone is allowed to sync contacts.
 *
 * So we now send the patch indexed by the phone-number jid AND by the LID,
 * with both jids inside, and we resolve the missing half through the LID
 * mapping store when WhatsApp has not told us yet.
 *
 *   .autosave                 menu
 *   .autosave on / off        toggle
 *   .autosave status          on/off, how many saved, last save, last problem
 *   .autosave list            the numbers saved since it was switched on
 *   .autosave resave          re-apply the patch to everything already saved
 *   .autosave test <number>   try one number right now and report what happened
 *   .autosave clear           forget the list (WhatsApp contacts stay)
 *   .end autosave             close the menu
 *
 * Owner only. State lives in data/autosave.json so it survives restarts.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'autosave.json');
const SESSION_TTL_MS = 10 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 6000;

let state = { enabled: false, saved: {}, lastError: null, lastSaveAt: null, lastSavedName: null };
let loaded = false;
const sessions = new Map();
const pending = new Set();

// ------------------------------------------------------------------ storage
function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function load() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      state = {
        enabled: !!raw.enabled,
        saved: raw.saved && typeof raw.saved === 'object' ? raw.saved : {},
        lastError: raw.lastError || null,
        lastSaveAt: raw.lastSaveAt || null,
        lastSavedName: raw.lastSavedName || null
      };
    }
  } catch (err) {
    console.error('[autosave] could not read state:', err.message);
  }
}

function ensureLoaded() {
  if (!loaded) {
    loaded = true;
    load();
  }
}

function save() {
  try {
    ensureDir();
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('[autosave] could not save state:', err.message);
  }
}

// ------------------------------------------------------------------ helpers
function say(sock, chatId, text, quoted) {
  return sock.sendMessage(chatId, { text }, quoted ? { quoted } : undefined).catch((err) => {
    console.error('[autosave] send failed:', err.message);
  });
}

function fmtWhen(iso) {
  if (!iso) return 'never';
  return new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Africa/Kampala',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function savedCount() {
  return Object.keys(state.saved).length;
}

function cleanName(raw) {
  if (!raw) return null;
  const name = String(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!name) return null;
  return name.slice(0, 40);
}

function digitsOf(jid) {
  if (!jid) return null;
  const user = String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
  return user.length >= 7 ? user : null;
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

// ------------------------------------------------------------------- LID map
async function lidForPn(sock, pn) {
  try {
    const store = sock?.signalRepository?.lidMapping;
    if (store && typeof store.getLIDForPN === 'function') {
      const lid = await withTimeout(store.getLIDForPN(pn), LOOKUP_TIMEOUT_MS);
      if (lid && String(lid).endsWith('@lid')) return lid;
    }
  } catch (err) {
    console.error('[autosave] getLIDForPN failed:', err.message);
  }
  return null;
}

async function pnForLid(sock, lid) {
  try {
    const store = sock?.signalRepository?.lidMapping;
    if (store && typeof store.getPNForLID === 'function') {
      const pn = await withTimeout(store.getPNForLID(lid), LOOKUP_TIMEOUT_MS);
      if (pn && String(pn).endsWith('@s.whatsapp.net')) return pn;
    }
  } catch (err) {
    console.error('[autosave] getPNForLID failed:', err.message);
  }
  return null;
}

/**
 * Work out both halves of one person's identity from a message.
 * rc14 delivers LIDs, so prefer the phone-number alias WhatsApp supplies.
 */
async function identities(sock, message, chatId) {
  const key = message.key || {};
  const all = [chatId, key.remoteJidAlt, key.participantAlt, key.participant].filter((c) => typeof c === 'string');
  let pn = all.find((c) => c.endsWith('@s.whatsapp.net')) || null;
  let lid = all.find((c) => c.endsWith('@lid')) || null;

  if (!pn && lid) pn = await pnForLid(sock, lid);
  if (!lid && pn) lid = await lidForPn(sock, pn);

  return { pn, lid };
}

// ------------------------------------------------------- the contact patch
async function sendPatch(sock, jid, action) {
  if (typeof sock.addOrEditContact === 'function') return sock.addOrEditContact(jid, action);
  if (typeof sock.chatModify === 'function') return sock.chatModify({ contact: action }, jid);
  throw new Error('this WhatsApp library cannot edit contacts');
}

/**
 * Write one contact. Sends the patch twice when we know both jids: once
 * indexed by the phone number (what the phone does) and once by the LID, so
 * chats that arrive addressed to the LID resolve to the same name.
 */
async function writeContact(sock, { pn, lid, name }) {
  const action = { firstName: name, fullName: name, saveOnPrimaryAddressbook: true };
  if (pn) action.pnJid = pn;
  if (lid) action.lidJid = lid;

  const primary = pn || lid;
  if (!primary) throw new Error('no usable jid');

  await sendPatch(sock, primary, action);

  if (pn && lid) {
    try {
      await sendPatch(sock, lid, action);
    } catch (err) {
      console.error('[autosave] lid-indexed patch failed:', err.message);
    }
  }
  return primary;
}

async function lookupName(sock, jid) {
  try {
    if (typeof sock.getName === 'function') {
      const name = await withTimeout(sock.getName(jid), LOOKUP_TIMEOUT_MS);
      if (cleanName(name)) return cleanName(name);
    }
  } catch (err) {
    /* names are best-effort */
  }
  return null;
}

// ------------------------------------------------------- the auto-save hook
async function maybeSave(sock, message, ctx = {}) {
  ensureLoaded();
  if (!state.enabled) return false;
  if (!message || !message.key) return false;
  if (message.key.fromMe) return false;

  const chatId = ctx.chatId || message.key.remoteJid || '';
  if (!chatId) return false;
  if (chatId === 'status@broadcast') return false;
  if (chatId.endsWith('@g.us') || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast')) return false;
  if (ctx.isGroup) return false;
  if (ctx.isOwner) return false;

  const { pn, lid } = await identities(sock, message, chatId);
  const target = pn || lid;
  if (!target) return false;

  const digits = digitsOf(pn || chatId);
  if (!digits) return false;
  if (state.saved[digits]) return false;
  if (pending.has(digits)) return false;

  const name = cleanName(message.pushName) || (await lookupName(sock, target)) || `+${digits}`;

  pending.add(digits);
  try {
    await writeContact(sock, { pn, lid, name });
    state.saved[digits] = { jid: target, pn, lid, name, at: new Date().toISOString() };
    state.lastSaveAt = new Date().toISOString();
    state.lastSavedName = name;
    state.lastError = null;
    save();
    console.log(`[autosave] saved ${name} (${digits}, pn=${pn || '-'}, lid=${lid || '-'})`);
    return name;
  } catch (err) {
    state.lastError = `${err.message}`.slice(0, 200);
    save();
    console.error('[autosave] could not save', digits, '-', err.message);
    return false;
  } finally {
    pending.delete(digits);
  }
}

// -------------------------------------------------------------------- menus
function statusLine() {
  return state.enabled ? '🟢 *ON*' : '🔴 *OFF*';
}

function menu() {
  return [
    '⚙️ *AUTO-SAVE NUMBERS*',
    '',
    `Status: ${statusLine()}`,
    `Saved so far: *${savedCount()}*`,
    state.lastSaveAt ? `Last save: *${state.lastSavedName}* · ${fmtWhen(state.lastSaveAt)}` : 'Last save: never',
    state.lastError ? `⚠️ Last problem: ${state.lastError}` : '',
    '',
    '1️⃣ Turn ' + (state.enabled ? '*OFF*' : '*ON*') + ' — save every new number that messages me',
    '2️⃣ Show what I saved',
    '3️⃣ Clear the saved list',
    '4️⃣ *Re-save all* — rewrite the contacts with both jids (use this if names did not appear)',
    '0️⃣ Close',
    '',
    'With it *ON*, the first message from a new number creates a WhatsApp contact',
    'named exactly as they saved it, and asks the phone to copy it into the',
    'address book too.',
    '',
    'Reply with a number, or send *.end autosave*.'
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function listMenu() {
  const entries = Object.entries(state.saved).sort((a, b) => (a[1].at < b[1].at ? 1 : -1));
  if (!entries.length) return '📭 Nothing saved yet.' + (state.enabled ? '' : ' Auto-save is *off* — send *.autosave on* first.');
  const shown = entries.slice(0, 40);
  return [
    '📇 *SAVED NUMBERS*',
    '',
    ...shown.map(([digits, v], i) => {
      const ids = `${v.pn ? 'pn' : ''}${v.pn && v.lid ? '+' : ''}${v.lid ? 'lid' : ''}`;
      return `${i + 1}. *${v.name}* · +${digits}${ids ? ` · ${ids}` : ''} · ${fmtWhen(v.at)}`;
    }),
    entries.length > shown.length ? `…and ${entries.length - shown.length} older` : '',
    '',
    `Total: *${entries.length}*`,
    '_Send_ *.autosave clear* _to empty this list (your WhatsApp contacts stay)._'
  ]
    .filter((l) => l !== '')
    .join('\n');
}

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

async function toggle(sock, chatId, quoted) {
  state.enabled = !state.enabled;
  save();
  await say(
    sock,
    chatId,
    state.enabled
      ? `✅ Auto-save is *ON*.\nFrom now on every new number that messages me gets saved with the name they use on WhatsApp.\n\n${menu()}`
      : `⏹ Auto-save is *OFF*. Nothing new will be saved.\n\n${menu()}`,
    quoted
  );
}

// ------------------------------------------------------------ re-save / test
async function resaveAll(sock, chatId, quoted) {
  const entries = Object.entries(state.saved);
  if (!entries.length) {
    await say(sock, chatId, '📭 Nothing saved yet.', quoted);
    return;
  }
  let ok = 0;
  const failed = [];
  for (const [digits, v] of entries) {
    let pn = v.pn || (v.jid && v.jid.endsWith('@s.whatsapp.net') ? v.jid : null);
    let lid = v.lid || (v.jid && v.jid.endsWith('@lid') ? v.jid : null);
    if (!pn && lid) pn = await pnForLid(sock, lid);
    if (!lid && pn) lid = await lidForPn(sock, pn);
    try {
      await writeContact(sock, { pn, lid, name: v.name });
      v.pn = pn;
      v.lid = lid;
      v.jid = pn || lid || v.jid;
      v.resavedAt = new Date().toISOString();
      ok++;
    } catch (err) {
      failed.push(`+${digits} (${err.message})`);
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  save();
  await say(
    sock,
    chatId,
    [
      '🔁 *RE-SAVED*',
      '',
      `Written again: *${ok}*`,
      failed.length ? `Could not write: *${failed.length}*` : '',
      failed.length ? failed.slice(0, 8).join('\n') : '',
      '',
      'Open WhatsApp → New chat and search one of the names. If the name shows',
      'there but not in the phone Contacts app, the phone is not syncing',
      'WhatsApp contacts to the address book (Android: WhatsApp → Settings →',
      'Chats → Sync contacts; iOS writes them when the app is open).'
    ]
      .filter((l) => l !== '')
      .join('\n'),
    quoted
  );
}

async function testNumber(sock, chatId, quoted, raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits || digits.length < 7) {
    await say(sock, chatId, 'Send it like *.autosave test 256700000000*', quoted);
    return;
  }
  const pn = digits.endsWith('@s.whatsapp.net') ? digits : `${digits}@s.whatsapp.net`;
  const name = `+${digits}`;
  let lid = null;
  try {
    lid = await lidForPn(sock, pn);
    await writeContact(sock, { pn, lid, name });
    state.saved[digits] = { jid: pn, pn, lid, name, at: new Date().toISOString() };
    state.lastSaveAt = new Date().toISOString();
    state.lastSavedName = name;
    state.lastError = null;
    save();
    await say(
      sock,
      chatId,
      `✅ Patch accepted for *+${digits}*.\npn: ${pn}\nlid: ${lid || 'not known yet'}\n\nSaved with the name *${name}*. If you want a real name, edit that contact on the phone — or wait, the name comes from their own WhatsApp profile.`,
      quoted
    );
  } catch (err) {
    state.lastError = `${err.message}`.slice(0, 200);
    save();
    await say(sock, chatId, `❌ *+${digits}* failed: ${err.message}`, quoted);
  }
}

// ------------------------------------------------------------------- public
async function handle(sock, message, ctx) {
  ensureLoaded();
  const text = (ctx.rawText || '').trim();
  const isCmd = /^\.autosave\b/i.test(text);
  const isEnd = /^\.end\s+autosave$/i.test(text);
  const inSession = isActive(ctx.chatId, ctx.senderId);

  if (!isCmd && !isEnd && !inSession) return false;

  if (!ctx.isOwner) {
    if (isCmd || isEnd) {
      await say(sock, ctx.chatId, '❌ *.autosave* is owner-only.', message);
      return true;
    }
    return false;
  }

  if (isEnd) {
    sessions.delete(sessionKey(ctx.chatId, ctx.senderId));
    await say(sock, ctx.chatId, '🛑 Auto-save menu closed.', message);
    return true;
  }

  const sub = /^\.autosave\s+(on|off|status|list|clear|resave|test)\b\s*([\s\S]*)$/i.exec(text);
  if (sub) {
    const action = sub[1].toLowerCase();
    const arg = (sub[2] || '').trim();
    sessions.delete(sessionKey(ctx.chatId, ctx.senderId));

    if (action === 'on' || action === 'off') {
      const want = action === 'on';
      if (state.enabled === want) {
        await say(sock, ctx.chatId, `Already *${want ? 'ON' : 'OFF'}*.\n\n${menu()}`, message);
        return true;
      }
      await toggle(sock, ctx.chatId, message);
      return true;
    }
    if (action === 'status') {
      await say(sock, ctx.chatId, menu(), message);
      return true;
    }
    if (action === 'list') {
      await say(sock, ctx.chatId, listMenu(), message);
      return true;
    }
    if (action === 'resave') {
      await resaveAll(sock, ctx.chatId, message);
      return true;
    }
    if (action === 'test') {
      await testNumber(sock, ctx.chatId, message, arg);
      return true;
    }
    if (action === 'clear') {
      const n = savedCount();
      state.saved = {};
      state.lastSavedName = null;
      save();
      await say(sock, ctx.chatId, `🧽 Forgot *${n}* saved number${n === 1 ? '' : 's'}. Your WhatsApp contacts were not touched.`, message);
      return true;
    }
  }

  if (isCmd) {
    sessions.set(sessionKey(ctx.chatId, ctx.senderId), { step: 'menu', at: Date.now() });
    await say(sock, ctx.chatId, menu(), message);
    return true;
  }

  if (!inSession) return false;

  switch (text.replace(/[^0-9]/g, '')) {
    case '1':
      await toggle(sock, ctx.chatId, message);
      return true;
    case '2':
      await say(sock, ctx.chatId, listMenu(), message);
      return true;
    case '3':
      if (!savedCount()) {
        await say(sock, ctx.chatId, `📭 The list is already empty.\n\n${menu()}`, message);
        return true;
      }
      sessions.set(sessionKey(ctx.chatId, ctx.senderId), { step: 'confirmClear', at: Date.now() });
      await say(
        sock,
        ctx.chatId,
        `⚠️ Forget the *${savedCount()}* saved number${savedCount() === 1 ? '' : 's'}?\nThe contacts themselves stay in WhatsApp — this only empties my list.\n\nReply *yes* to confirm, anything else cancels.`,
        message
      );
      return true;
    case '4':
      await resaveAll(sock, ctx.chatId, message);
      return true;
    case '0':
      sessions.delete(sessionKey(ctx.chatId, ctx.senderId));
      await say(sock, ctx.chatId, '✅ Closed.', message);
      return true;
    default:
      break;
  }

  if (sessions.get(sessionKey(ctx.chatId, ctx.senderId))?.step === 'confirmClear') {
    sessions.set(sessionKey(ctx.chatId, ctx.senderId), { step: 'menu', at: Date.now() });
    if (/^y(es|eah)?$/i.test(text)) {
      const n = savedCount();
      state.saved = {};
      state.lastSavedName = null;
      save();
      await say(sock, ctx.chatId, `🧽 Cleared *${n}* entr${n === 1 ? 'y' : 'ies'}.\n\n${menu()}`, message);
    } else {
      await say(sock, ctx.chatId, `👍 Nothing cleared.\n\n${menu()}`, message);
    }
    return true;
  }

  await say(sock, ctx.chatId, `❓ Reply with a number.\n\n${menu()}`, message);
  return true;
}

module.exports = {
  maybeSave,
  handle,
  isActive,
  _state: () => state,
  _reload: () => {
    loaded = false;
    ensureLoaded();
  },
  _writeContact: writeContact,
  _identities: identities
};

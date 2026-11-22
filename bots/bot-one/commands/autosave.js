/**
 * .autosave — save every new number that messages the bot into the bot's
 * WhatsApp address book, using the name that person uses on WhatsApp.
 *
 * ON  → the first message from a number we have not saved yet creates a
 *       contact: firstName/fullName = their WhatsApp push name, saved on the
 *       primary address book so it shows up on the phone too.
 * OFF → nothing is touched.
 *
 * Only private chats are saved. Groups, status broadcasts and channels are
 * ignored, and the owner's own numbers are skipped.
 *
 *   .autosave               open the menu
 *   .autosave on / off      toggle
 *   .autosave status        is it on, how many saved, last error
 *   .autosave list          the numbers saved since it was switched on
 *   .autosave clear         forget that list (the WhatsApp contacts stay)
 *   .end autosave           close the menu
 *
 * Owner only. State lives in data/autosave.json so it survives restarts.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'autosave.json');
const SESSION_TTL_MS = 10 * 60 * 1000;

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

// Which jid do we save against? rc14 delivers LIDs, so prefer the phone-number
// alias when WhatsApp gives us one, and keep the lid as an extra field.
function contactJid(message, chatId) {
  const key = message.key || {};
  const phone = [chatId, key.remoteJidAlt, key.participantAlt, key.participant].find(
    (c) => typeof c === 'string' && c.endsWith('@s.whatsapp.net')
  );
  const lid = [chatId, key.remoteJidAlt, key.participantAlt, key.participant].find(
    (c) => typeof c === 'string' && c.endsWith('@lid')
  );
  return { phone: phone || null, lid: lid || null };
}

async function lookupName(sock, jid) {
  try {
    if (typeof sock.getName === 'function') {
      const name = await sock.getName(jid);
      if (cleanName(name)) return cleanName(name);
    }
  } catch (err) {
    /* names are best-effort */
  }
  return null;
}

// ------------------------------------------------------- the auto-save hook
/**
 * Called for every notify message, before command handling. Returns the name
 * it saved (or false). Never throws.
 */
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

  const { phone, lid } = contactJid(message, chatId);
  const target = phone || lid;
  if (!target) return false;

  const digits = digitsOf(phone || chatId);
  if (!digits) return false;
  if (state.saved[digits]) return false;
  if (pending.has(digits)) return false;

  let name = cleanName(message.pushName) || (await lookupName(sock, target)) || `+${digits}`;

  pending.add(digits);
  try {
    if (typeof sock.addOrEditContact !== 'function') throw new Error('this WhatsApp library cannot edit contacts');
    const contact = { firstName: name, fullName: name, saveOnPrimaryAddressbook: true };
    if (phone) contact.pnJid = phone;
    if (lid) contact.lidJid = lid;

    await sock.addOrEditContact(target, contact);

    state.saved[digits] = { jid: target, name, at: new Date().toISOString() };
    state.lastSaveAt = new Date().toISOString();
    state.lastSavedName = name;
    state.lastError = null;
    save();
    console.log(`[autosave] saved ${name} (${digits})`);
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
    '0️⃣ Close',
    '',
    'With it *ON*, the first message from a new number creates a contact using',
    'the name they use on WhatsApp, saved to your phone address book too.',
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
    ...shown.map(([digits, v], i) => `${i + 1}. *${v.name}* · +${digits} · ${fmtWhen(v.at)}`),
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

  const sub = /^\.autosave\s+(on|off|status|list|clear)(?:\s|$)/i.exec(text);
  if (sub) {
    const action = sub[1].toLowerCase();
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

  // bare digits inside the menu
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
  }
};

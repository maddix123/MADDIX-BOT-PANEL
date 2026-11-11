/**
 * Live branding for a running bot.
 *
 * The panel writes every branding change to one shared JSON file. Each bot polls
 * that file (cheap: one small read every 3s) and updates its in-memory values, so
 * saving in the admin UI takes effect on ALREADY-CONNECTED bots immediately —
 * no restart, no redeploy. Future bots read the same file at startup.
 *
 * Reads are wrapped: a missing/corrupt file never breaks or reverts a bot, it just
 * keeps the last known-good values.
 */
const fs = require('fs');

const state = {
  botName: '',
  botOwner: '',
  channelLink: '',
  channelJid: '',
  promoLabel: '',
  promoIcon: '',
  promoUrl: '',
  promoAsButton: true,
  songAsDocument: true,
  preferFastSongs: true,
  groupLink: '',
  _mtime: 0,
  // true once the shared file has been read: from then on the file is
  // authoritative, including deliberate blanks (promo switched off etc.)
  _loaded: false
};

let timer = null;
let filePath = '';

function apply(obj) {
  if (!obj || typeof obj !== 'object') return false;
  let changed = false;
  for (const key of ['botName', 'botOwner', 'channelLink', 'channelJid', 'promoLabel', 'promoIcon', 'promoUrl', 'groupLink']) {
    if (typeof obj[key] === 'string' && obj[key] !== state[key]) {
      state[key] = obj[key];
      changed = true;
    }
  }
  if (typeof obj.promoAsButton === 'boolean' && obj.promoAsButton !== state.promoAsButton) {
    state.promoAsButton = obj.promoAsButton;
    changed = true;
  }
  if (typeof obj.songAsDocument === 'boolean' && obj.songAsDocument !== state.songAsDocument) {
    state.songAsDocument = obj.songAsDocument;
    changed = true;
  }
  if (typeof obj.preferFastSongs === 'boolean' && obj.preferFastSongs !== state.preferFastSongs) {
    state.preferFastSongs = obj.preferFastSongs;
    changed = true;
  }
  return changed;
}

function readFile(log = console.log) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (st.mtimeMs === state._mtime) return false;   // unchanged
    const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    state._mtime = st.mtimeMs;
    state._loaded = true;
    const changed = apply(obj);
    if (changed) {
      const promo = state.promoUrl
        ? `${state.promoIcon ? state.promoIcon + ' ' : ''}${state.promoLabel || 'Link'}: ${state.promoUrl}`
        : 'off';
      log(`[branding] live update applied (promo: ${promo})`);
    }
    return changed;
  } catch (_) {
    return false;   // keep last good values
  }
}

/** Start with the instance's own settings, then follow the shared file. */
function initLiveBranding(initial = {}, opts = {}) {
  apply(initial);
  filePath = opts.file || process.env.BRANDING_FILE || '';
  const log = opts.log || console.log;
  const intervalMs = opts.intervalMs || 3000;

  if (!filePath) return state;
  readFile(log);                     // pick up anything already published
  if (timer) clearInterval(timer);
  timer = setInterval(() => readFile(log), intervalMs);
  if (timer.unref) timer.unref();    // never hold the process open
  return state;
}

function getBranding() { return state; }

module.exports = { initLiveBranding, getBranding };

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
  promoLinks: [],          // several links, listed on every reply
  promoStyle: 'fancy',     // 'fancy' = styled cards, 'plain' = one line each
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

/** Keep only renderable links: enabled, with an http(s) URL. */
function normalisePromoLinks(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((l) => l && l.enabled !== false && /^https?:\/\//i.test(String(l.url || '').trim()))
    .map((l) => ({
      icon: String(l.icon || '').trim().slice(0, 8),
      label: String(l.label || '').trim().slice(0, 40),
      url: String(l.url || '').trim()
    }))
    .slice(0, 12);
}

/** One formatted line per link — exactly what gets appended to a reply. */
function promoLinkLines() {
  return getPromoLinks().map(
    (l) => `${l.icon ? l.icon + ' ' : ''}${l.label || 'Link'}: ${l.url}`
  );
}

/** All active promo links, falling back to the legacy single promo fields. */
function getPromoLinks() {
  if (state.promoLinks && state.promoLinks.length) return state.promoLinks;
  const legacy = normalisePromoLinks([{ icon: state.promoIcon, label: state.promoLabel, url: state.promoUrl }]);
  return legacy;
}

function apply(obj) {
  if (!obj || typeof obj !== 'object') return false;
  let changed = false;
  for (const key of ['botName', 'botOwner', 'channelLink', 'channelJid', 'promoLabel', 'promoIcon', 'promoUrl', 'groupLink', 'promoStyle']) {
    if (typeof obj[key] === 'string' && obj[key] !== state[key]) {
      state[key] = obj[key];
      changed = true;
    }
  }
  if (Array.isArray(obj.promoLinks)) {
    const next = normalisePromoLinks(obj.promoLinks);
    if (JSON.stringify(next) !== JSON.stringify(state.promoLinks)) {
      state.promoLinks = next;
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
      const links = promoLinkLines();
      log(`[branding] live update applied (promo: ${links.length ? links.length + ' link(s) → ' + links.join(' | ') : 'off'})`);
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

module.exports = { initLiveBranding, getBranding, getPromoLinks, promoLinkLines };

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// One file, watched by every bot process (connected or future).
// Kept outside any instance directory so all bots — including ones deployed
// later — read exactly the same values.
export const BRANDING_FILE = path.join(__dirname, '../../bots/shared-branding.json');

const FIELDS = ['botName', 'botOwner', 'ownerNumber', 'packname', 'author', 'channelLink', 'channelJid', 'promoLabel', 'promoIcon', 'promoUrl', 'promoAsButton', 'songAsDocument', 'preferFastSongs', 'groupLink', 'promoStyle'];

/**
 * Normalised promo links, in the order the admin arranged them.
 * A link survives only if it is enabled and carries an http(s) URL, so the bots
 * never have to re-validate anything.
 */
export function normalisePromoLinks(links, legacy = {}) {
  let list = Array.isArray(links) ? links : [];
  if (!list.length && legacy && legacy.url) {
    list = [{ icon: legacy.icon, label: legacy.label, url: legacy.url, enabled: true }];
  }
  return list
    .filter((l) => l && l.enabled !== false)
    .map((l) => ({
      icon: String(l.icon || '').trim().slice(0, 8),
      label: String(l.label || '').trim().slice(0, 40),
      url: String(l.url || '').trim()
    }))
    .filter((l) => /^https?:\/\//i.test(l.url))
    .slice(0, 12);
}

/** Write the current branding for all bots to pick up. */
export function publishBranding(branding) {
  try {
    const payload = { _updatedAt: new Date().toISOString() };
    for (const f of FIELDS) payload[f] = branding?.[f] ?? '';
    // array field, published separately (never through the ?? '' loop)
    payload.promoLinks = normalisePromoLinks(branding?.promoLinks, {
      icon: branding?.promoIcon,
      label: branding?.promoLabel,
      url: branding?.promoUrl
    });
    fs.mkdirSync(path.dirname(BRANDING_FILE), { recursive: true });
    // write-then-rename so a bot polling mid-write can never read half a file
    const tmp = BRANDING_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, BRANDING_FILE);
    return { file: BRANDING_FILE, at: payload._updatedAt };
  } catch (err) {
    console.error('[branding] publish failed:', err.message);
    return { file: BRANDING_FILE, error: err.message };
  }
}

/** Ensure the file exists at panel startup so bots never start blind. */
export async function ensureBrandingPublished() {
  try {
    const { default: Branding } = await import('../models/Branding.js');
    const branding = await Branding.getBranding();
    return publishBranding(branding);
  } catch (err) {
    console.error('[branding] could not publish at startup:', err.message);
    return null;
  }
}

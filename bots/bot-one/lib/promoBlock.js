/**
 * Formats the promo links block that is appended to every bot reply.
 *
 * WhatsApp's text formatting is the only styling available to a linked-device
 * bot: *bold*, _italic_, ~strike~, ```mono```, plus emoji and line drawing.
 * URLs must stay as plain text (inside mono/bold they stop being tappable), so
 * each link sits on its own line right after its bold label.
 *
 *   ━━━━━━━━━━━━━━
 *   *🔗 QUICK LINKS*
 *   ━━━━━━━━━━━━━━
 *
 *   🎬 *YOUR BRAND*
 *   ↳ https://example.com/movies
 *
 *   🛒 *YOUR SHOP*
 *   ↳ https://your-panel.example.com
 *
 *   ━━━━━━━━━━━━━━
 *   _👆 Tap any link to open_
 *
 * `style: 'plain'` falls back to the old one-line-per-link output, so the admin
 * can switch it off from the panel without a redeploy.
 */
const DIVIDER = '━━━━━━━━━━━━━━━';

function cleanLabel(label) {
  const value = String(label || '').trim();
  return value || 'Link';
}

function cleanIcon(icon) {
  return String(icon || '').trim();
}

/** Plain one-per-line block ("🎬 Label: url"). */
function buildPlainBlock(links) {
  return links
    .map((l) => {
      const icon = cleanIcon(l.icon);
      return `${icon ? icon + ' ' : ''}${cleanLabel(l.label)}: ${l.url}`;
    })
    .join('\n');
}

/** Styled, tappable card block. */
function buildFancyBlock(links, { title = '🔗 QUICK LINKS', footer = '👆 Tap any link to open' } = {}) {
  const cards = links
    .map((l) => {
      const icon = cleanIcon(l.icon) || '🔗';
      return `${icon} *${cleanLabel(l.label)}*\n↳ ${l.url}`;
    })
    .join('\n\n');

  return [
    DIVIDER,
    `*${title}*`,
    DIVIDER,
    '',
    cards,
    '',
    DIVIDER,
    `_${footer}_`
  ].join('\n');
}

/** Build the block for the current links; '' when there is nothing to show. */
function buildPromoBlock(links, { style = 'fancy', title, footer } = {}) {
  if (!Array.isArray(links) || !links.length) return '';
  if (String(style).toLowerCase() === 'plain') return buildPlainBlock(links);
  return buildFancyBlock(links, { title, footer });
}

module.exports = { buildPromoBlock, buildFancyBlock, buildPlainBlock, DIVIDER };

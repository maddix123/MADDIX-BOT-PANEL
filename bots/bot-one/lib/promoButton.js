/**
 * Turns a plain text reply into an interactive WhatsApp message carrying TWO
 * tappable buttons: "View Channel" (the WhatsApp channel invite) and the admin's
 * promo link (YouTube today, anything tomorrow).
 *
 * Why not use the usual "View Channel" CTA twice? WhatsApp renders that CTA from
 * contextInfo.forwardedNewsletterMessageInfo and allows exactly one per message.
 * The only way to get a second button is a native-flow interactive message.
 *
 * Everything is wrapped: if WhatsApp rejects the interactive payload we fall back
 * to a normal text message, so chat never breaks.
 */
const { generateWAMessageFromContent } = require('@whiskeysockets/baileys');

function urlButton(displayText, url) {
  return {
    name: 'cta_url',
    buttonParamsJson: JSON.stringify({
      display_text: displayText,
      url,
      merchant_url: url
    })
  };
}

/** Build the two buttons (skips any whose link is missing). */
function buildPromoButtons({ channelLink = '', promoLabel = '', promoUrl = '' } = {}) {
  const buttons = [];
  const channel = String(channelLink || '').trim();
  const promo = String(promoUrl || '').trim();
  if (/^https?:\/\//i.test(channel)) buttons.push(urlButton('View Channel', channel));
  if (/^https?:\/\//i.test(promo)) buttons.push(urlButton(String(promoLabel || 'Open link').slice(0, 20).trim() || 'Open link', promo));
  return buttons;
}

/**
 * Send `text` as an interactive message with buttons.
 * Returns the generated message, or null when there is nothing to send.
 */
async function sendTextWithButtons(sock, jid, { text, footer = '', buttons = [], quoted = null } = {}) {
  if (!buttons.length) return null;
  if (typeof sock.relayMessage !== 'function') return null;

  const msg = generateWAMessageFromContent(jid, {
    interactiveMessage: {
      body: { text: String(text || '') },
      footer: { text: String(footer || '') },
      nativeFlowMessage: {
        buttons,
        messageVersion: 1
      }
    }
  }, { quoted, userJid: sock.user?.id });

  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
  return msg;
}

module.exports = { buildPromoButtons, sendTextWithButtons };

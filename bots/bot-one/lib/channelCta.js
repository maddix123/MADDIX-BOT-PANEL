/**
 * Adds a "View Channel" call-to-action to every message the bot sends.
 *
 * WhatsApp renders that CTA when an outgoing message carries
 * contextInfo.forwardedNewsletterMessageInfo — this wrapper injects it once,
 * centrally, instead of editing 250+ command files.
 *
 * It needs the channel's newsletter JID (e.g. 1203630xxxxxxxxx@newsletter),
 * NOT the invite link. Resolution order:
 *   1. CHANNEL_JID from the environment   (set by the panel / admin)
 *   2. a cached value in .channel_jid     (resolved earlier by this bot)
 *   3. newsletterMetadata() over the live socket, using the invite code
 *      embedded in CHANNEL_LINK — result is cached to .channel_jid
 *
 * If none resolve, messages are sent untouched (fails open, never breaks chat).
 */
const fs = require('fs');
const path = require('path');
const { getBranding, getPromoLinks } = require('./liveBranding');
const { buildPromoBlock } = require('./promoBlock');
const { buildPromoButtons, sendTextWithButtons } = require('./promoButton');

const CACHE_FILE = path.join(__dirname, '..', '.channel_jid');
let resolvedJid = null;
let attempted = false;

function inviteCodeFromLink(link) {
  if (!link) return '';
  const m = String(link).match(/channel\/([A-Za-z0-9]+)/);
  return m ? m[1] : '';
}

function cachedJid() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const v = fs.readFileSync(CACHE_FILE, 'utf8').trim();
      return v || null;
    }
  } catch (_) {}
  return null;
}

/** Best-effort: ask WhatsApp for the channel's JID using its invite code. */
async function resolveChannelJid(sock, link, log = console.log) {
  resolvedJid = process.env.CHANNEL_JID || cachedJid() || null;
  if (resolvedJid) {
    log(`[channel] using channel JID ${resolvedJid}`);
    return resolvedJid;
  }
  const code = inviteCodeFromLink(link);
  if (!code || !sock || typeof sock.newsletterMetadata !== 'function') return null;
  if (attempted) return resolvedJid;
  attempted = true;
  try {
    const meta = await sock.newsletterMetadata('invite', code);
    if (meta && meta.id) {
      resolvedJid = meta.id;
      try { fs.writeFileSync(CACHE_FILE, resolvedJid); } catch (_) {}
      log(`[channel] resolved ${code} -> ${resolvedJid} (${meta.name || 'unnamed'})`);
      return resolvedJid;
    }
  } catch (err) {
    log(`[channel] could not resolve invite ${code}: ${err.message}`);
  }
  return null;
}

/**
 * Patch sock.sendMessage so every outgoing message carries the channel CTA.
 * Skips: already-tagged messages, reactions, protocol messages, and the bot's
 * own presence/status broadcasts where the CTA makes no sense.
 */
function attachChannelCta(sock, opts = {}) {
  const {
    botName = 'Maddix Bot',
    channelLink: channelLinkArg = '',
    promoLabel: promoLabelArg = '',
    promoIcon: promoIconArg = '',
    promoUrl: promoUrlArg = ''
  } = opts;
  if (sock.__channelCtaAttached) return;
  sock.__channelCtaAttached = true;

  const original = sock.sendMessage.bind(sock);
  const log = opts.log || console.log;

  sock.sendMessage = async (jid, content, options = {}) => {
    let promoLine = '';
    let promoLines = [];
    let promoUrl = '';
    let promoLabel = '';

    try {
      // ---- 1. promo links (YouTube, Telegram, TikTok, a website…) in the body ----
      // The "View Channel" CTA can only open a WhatsApp channel, so external
      // links also live in the text/caption to stay tappable even if buttons fail.
      // EVERY enabled link is listed, one per line, in the admin's order.
      const _live = getBranding();
      // Once the shared branding file has been read it is authoritative: a
      // deliberately blank link list must beat the attach-time values
      // (that is how the admin switches the promo block off).
      const liveMode = !!_live._loaded;
      let links = liveMode ? getPromoLinks() : [];
      if (!liveMode) {
        if (promoUrlArg) {
          links = [{
            icon: promoIconArg !== '' ? promoIconArg : '\u25b6\ufe0f',
            label: promoLabelArg || '',
            url: promoUrlArg
          }];
        }
      }
      promoUrl = links.length ? links[0].url : '';
      promoLabel = links.length ? (links[0].label || '') : '';

      if (links.length && content && typeof content === 'object' && !Array.isArray(content)) {
        const isText = typeof content.text === 'string';
        const isCaption = typeof content.caption === 'string';
        if (isText || isCaption) {
          const body = isText ? content.text : content.caption;
          // never list the same link twice (e.g. a command that already prints it)
          const missing = links.filter((l) => !body.includes(l.url));
          if (missing.length) {
            // styled, tappable block (admin can switch to plain from the panel)
            promoLine = buildPromoBlock(missing, { style: _live.promoStyle || 'fancy' });
            promoLines = promoLine.split('\n');
            // a media message without a caption starts straight with the block
            const next = body.trim() ? `${body}\n\n${promoLine}` : promoLine;
            if (isText) content.text = next;
            else content.caption = next;
          }
        }
      }

      // ---- 2. "View Channel" CTA (WhatsApp channel only) ----
      const _lj = getBranding().channelJid;
      if (_lj) resolvedJid = _lj;
      if (content && resolvedJid) {
        const skip =
          content.react || content.protocolMessage || content.pollUpdateMessage ||
          content.eventMessage || content.delete;
        // status@broadcast and newsletters don't render the CTA
        const skipJid = !jid || jid === 'status@broadcast' || jid.endsWith('@broadcast');

        if (!skip && !skipJid) {
          const cta = {
            forwardingScore: 999,
            isForwarded: true,
            forwardedNewsletterMessageInfo: {
              newsletterJid: resolvedJid,
              newsletterName: botName,
              serverMessageId: -1
            }
          };
          if (Array.isArray(content)) {
            for (const item of content) {
              if (item && typeof item === 'object' && !item.contextInfo?.forwardedNewsletterMessageInfo) {
                item.contextInfo = { ...(item.contextInfo || {}), ...cta };
              }
            }
          } else if (typeof content === 'object' && !content.contextInfo?.forwardedNewsletterMessageInfo) {
            content.contextInfo = { ...(content.contextInfo || {}), ...cta };
          }
        }
      }
    } catch (_) {
      /* never let branding break a send */
    }

    // ---- 3. Two-button card for plain text replies ----
    // WhatsApp allows exactly one forwardedNewsletterMessageInfo CTA per message,
    // so a SECOND button (the promo link) needs an interactive message.
    const buttonsWanted = getBranding().promoAsButton !== false;
    const isPlainText = content && typeof content === 'object' && !Array.isArray(content) &&
      typeof content.text === 'string' && !content.image && !content.video &&
      !content.audio && !content.document && !content.sticker && !content.react;

    if (buttonsWanted && isPlainText && promoUrl) {
      try {
        const _b = getBranding();
        const channelForButton = (_b._loaded ? _b.channelLink : channelLinkArg) || channelLinkArg || '';
        const buttons = buildPromoButtons({
          channelLink: channelForButton,
          promoLabel: promoLabel || 'Open link',
          promoUrl
        });
        if (buttons.length) {
          const bodyText = promoLine
            ? content.text.replace(`\n\n${promoLine}`, '')
            : content.text;
          const sent = await sendTextWithButtons(sock, jid, {
            text: bodyText,
            footer: botName,
            buttons,
            quoted: options && options.quoted ? options.quoted : null
          });
          if (sent) return sent;
        }
      } catch (err) {
        log(`[promo-button] fell back to plain text: ${err.message}`);
      }
    }

    return original(jid, content, options);
  };

  // kick off resolution in the background; patched sends work once it lands
  resolveChannelJid(sock, channelLinkArg).catch(() => {});
  return sock;
}

module.exports = { attachChannelCta, resolveChannelJid, inviteCodeFromLink };

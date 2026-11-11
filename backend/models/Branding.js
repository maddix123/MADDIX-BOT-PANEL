import mongoose from 'mongoose';

/**
 * Branding / settings the admin can change from the portal.
 *
 * Single document (key: 'branding'). Values here are what every deployed bot
 * instance receives as environment variables, so changing them in the admin UI
 * and restarting a bot is all that's needed to re-brand it — no code edits.
 */
const brandingSchema = new mongoose.Schema({
  key: { type: String, default: 'branding', unique: true },

  // Bot identity
  botName: { type: String, default: 'Maddix Bot', trim: true },
  botOwner: { type: String, default: 'maddix pro', trim: true },
  ownerNumber: { type: String, default: '256700000000', trim: true },
  packname: { type: String, default: 'Maddix Bot', trim: true },
  author: { type: String, default: 'maddix pro', trim: true },

  // Links
  channelLink: {
    type: String,
    default: 'https://whatsapp.com/channel/YOUR_CHANNEL_ID',
    trim: true
  },
  // Newsletter JID used for the "View Channel" CTA on every bot message.
  // Auto-resolved by the bot from channelLink if left empty.
  channelJid: { type: String, default: '', trim: true },
  // Extra tappable link appended to every bot message (YouTube, TikTok, site...).
  // Separate from channelLink because the "View Channel" CTA can only ever open
  // a WhatsApp channel — it cannot be pointed at an external URL.
  // Free-text label + icon shown before the promo link. Admin can point the
  // bot at anything (YouTube, Telegram, TikTok, a website), not just YouTube.
  promoLabel: { type: String, default: 'YouTube', trim: true },
  promoIcon: { type: String, default: '▶️', trim: true },
  // Send text replies as a card with two buttons (View Channel + promo link)
  // instead of only the channel CTA. Admin can switch it off from the panel.
  // OFF by default: some WhatsApp builds silently drop interactive messages sent
  // from a linked device, which looks like "the bot stopped replying". Turn it on
  // only after `.btntest` proves your account renders the buttons.
  promoAsButton: { type: Boolean, default: false },
  // How the promo links are drawn on every reply:
  //   'fancy' (default) = divider + bold label cards + "tap to open" footer
  //   'plain'           = one "icon Label: url" line per link (old look)
  promoStyle: { type: String, enum: ['fancy', 'plain'], default: 'fancy' },
  // .song / .video delivery: a real file with its proper name, or the inline player.
  songAsDocument: { type: Boolean, default: true },
  // .song speed policy: true = SoundCloud/Audius first (2-4 s), false = YouTube first (10-15 s).
  preferFastSongs: { type: Boolean, default: true },
  promoUrl: { type: String, default: 'https://www.youtube.com/@SingAgainABC', trim: true },
  // Several promo links, all listed on every bot reply (one per line).
  // The single promoIcon/promoLabel/promoUrl above are kept as the legacy
  // fallback for old bot builds and are re-derived from promoLinks[0] on save.
  promoLinks: {
    type: [
      new mongoose.Schema(
        {
          icon: { type: String, default: '🔗', trim: true },
          label: { type: String, default: '', trim: true },
          url: { type: String, default: '', trim: true },
          enabled: { type: Boolean, default: true }
        },
        { _id: false }
      )
    ],
    default: []
  },
  groupLink: {
    type: String,
    default: 'https://chat.whatsapp.com/YOUR_GROUP_CODE',
    trim: true
  },

  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

/** Fetch the single branding doc, creating it with defaults if missing. */
brandingSchema.statics.getBranding = async function () {
  let doc = await this.findOne({ key: 'branding' });
  if (!doc) doc = await this.create({ key: 'branding' });
  return doc;
};

export default mongoose.model('Branding', brandingSchema);

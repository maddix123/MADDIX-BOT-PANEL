// Maddix Bot — brand identity & settings.
// Every brand value can be overridden per-instance by the hosting panel:
// the panel writes these into each bot instance's .env when deploying.
// Defaults below are the Maddix brand; admins change them from
// Portal -> Admin -> Bot Branding, which lands in the instance .env.
require('dotenv').config();

const env = process.env;

const settings = {
  // ---- identity -----------------------------------------------------------
  botName:   env.BOT_NAME   || 'Maddix Bot',
  botOwner:  env.BOT_OWNER  || 'maddix pro',
  // Functional owner (gates owner-only commands). The panel sets this to the
  // renter's number at deploy time; the brand number is kept separately.
  ownerNumber:      env.OWNER_NUMBER || '256700000000',
  brandOwnerNumber: env.BRAND_OWNER_NUMBER || '256700000000',

  // ---- watermark on stickers / media --------------------------------------
  packname: env.PACKNAME || 'Maddix Bot',
  author:   env.AUTHOR   || 'maddix pro',

  // ---- links (admin-configurable from the panel) --------------------------
  channelLink: env.CHANNEL_LINK || 'https://whatsapp.com/channel/YOUR_CHANNEL_ID',
  promoLabel:  env.PROMO_LABEL  || 'YouTube',
  promoUrl:    env.PROMO_URL    || '',
  groupLink:   env.GROUP_LINK   || 'https://chat.whatsapp.com/YOUR_GROUP_CODE',
  ytch:        env.YT_CHANNEL   || 'maddix pro',

  // External pairing-code provider. Empty by default: this box generates
  // pairing codes itself through Baileys, so no third-party service is needed.
  // Set PAIRING_API_URL only if you deliberately want an external provider.
  pairingApiUrl: env.PAIRING_API_URL || '',

  // ---- behaviour ----------------------------------------------------------
  giphyApiKey: env.GIPHY_API_KEY || 'qnl7ssQChTdPjsKta2Ax2LMaGXz303tq',
  commandMode: env.COMMAND_MODE || 'public',
  maxStoreMessages: 20,
  storeWriteInterval: 10000,
  description: 'Maddix Bot — WhatsApp automation and group management.',
  version: '3.0.7',
  updateZipUrl: env.UPDATE_URL || 'https://github.com/maddix123/MADDIX-BOT-PANEL/archive/refs/heads/main.zip',
};

module.exports = settings;

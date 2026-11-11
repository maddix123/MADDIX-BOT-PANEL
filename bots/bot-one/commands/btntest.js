/**
 * .btntest — diagnostic: proves which reply shapes this WhatsApp account can
 * actually receive from the bot.
 *   1) a plain text reply (the normal path)
 *   2) the two-button interactive message (View Channel + promo link)
 * It then reports, in plain text, whether either send threw.
 */
async function btnTestCommand(sock, chatId, message) {
    const out = [];

    try {
        await sock.sendMessage(chatId, {
            text: 'TEST 1/2 — plain text reply.\nIf you can read this, normal replies work.'
        }, { quoted: message });
        out.push('1:plain OK');
    } catch (err) {
        out.push('1:plain FAILED (' + err.message + ')');
    }

    try {
        const live = require('../lib/liveBranding').getBranding();
        const { buildPromoButtons, sendTextWithButtons } = require('../lib/promoButton');
        const buttons = buildPromoButtons({
            channelLink: live.channelLink || process.env.CHANNEL_LINK || '',
            promoLabel: live.promoLabel || 'Open link',
            promoUrl: live.promoUrl || ''
        });
        const sent = await sendTextWithButtons(sock, chatId, {
            text: 'TEST 2/2 — interactive message.\nYou should see TWO buttons under this text.',
            footer: live.botName || 'Maddix Bot',
            buttons,
            quoted: message
        });
        out.push(sent ? '2:buttons SENT (' + buttons.length + ')' : '2:buttons SKIPPED');
    } catch (err) {
        out.push('2:buttons FAILED (' + err.message + ')');
    }

    try {
        await sock.sendMessage(chatId, { text: 'Self-check → ' + out.join(' | ') });
    } catch (_) { /* ignore */ }
}

module.exports = btnTestCommand;

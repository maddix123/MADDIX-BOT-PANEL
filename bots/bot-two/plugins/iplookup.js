/*****************************************************************************
 *                                                                           *
 *                     Developed By maddix pro                                *
 *                                                                           *
 *  🌐  GitHub   : https://github.com/maddix123                         *
 *  ▶️  YouTube  : https://whatsapp.com/channel/YOUR_CHANNEL_ID                       *
 *  💬  WhatsApp : https://whatsapp.com/channel/YOUR_CHANNEL_ID     *
 *                                                                           *
 *    © 2026 maddix123. All rights reserved.                            *
 *                                                                           *
 *    Description: This file is part of the Maddix Bot Project.                 *
 *                 Unauthorized copying or distribution is prohibited.       *
 *                                                                           *
 *****************************************************************************/
import axios from 'axios';
export default {
    command: 'whoisip',
    aliases: ['ip', 'iplookup'],
    category: 'search',
    description: 'Get location info from an IP or Domain',
    usage: '.ip <address/domain>',
    async handler(sock, message, args, context) {
        const chatId = context.chatId || message.key.remoteJid;
        const query = args[0];
        if (!query)
            return await sock.sendMessage(chatId, { text: 'Enter an IP or Domain (e.g., google.com).' });
        try {
            const res = await axios.get(`http://ip-api.com/json/${query}?fields=status,message,country,regionName,city,zip,isp,org,as,query`);
            const data = res.data;
            if (data.status === 'fail')
                return await sock.sendMessage(chatId, { text: `❌ Error: ${data.message}` });
            const info = `
🌐 *IP/Domain Lookup*
---
📍 *Target:* ${data.query}
🌍 *Country:* ${data.country}
🏙️ *City/Region:* ${data.city}, ${data.regionName}
📮 *Zip:* ${data.zip}
📡 *ISP:* ${data.isp}
🏢 *Organization:* ${data.org}
      `.trim();
            await sock.sendMessage(chatId, { text: info }, { quoted: message });
        }
        catch (err) {
            await sock.sendMessage(chatId, { text: '❌ Network error.' });
        }
    }
};
/*****************************************************************************
 *                                                                           *
 *                     Developed By maddix pro                                *
 *                                                                           *
 *  🌐  GitHub   : https://github.com/maddix123                         *
 *  ▶️  YouTube  : https://whatsapp.com/channel/YOUR_CHANNEL_ID                       *
 *  💬  WhatsApp : https://whatsapp.com/channel/YOUR_CHANNEL_ID     *
 *                                                                           *
 *    © 2026 maddix123. All rights reserved.                            *
 *                                                                           *
 *    Description: This file is part of the Maddix Bot Project.                 *
 *                 Unauthorized copying or distribution is prohibited.       *
 *                                                                           *
 *****************************************************************************/

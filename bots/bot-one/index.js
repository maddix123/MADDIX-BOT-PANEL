/**
 * Maddix Bot - A WhatsApp Bot
 * Copyright (c) 2024 maddix pro
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 * 
 * Credits:
 * - Baileys Library by @adiwajshing
 * - Pair Code implementation inspired by TechGod143 & DGXEON
 */
require('dotenv').config();
const MADDIX_INSTANCE_ID = process.env.INSTANCE_ID || 'maddix';
const MADDIX_PANEL_URL = process.env.PANEL_URL || 'http://localhost:4000';
const MADDIX_PAIRING = (process.env.PAIRING_NUMBER||'').replace(/\D/g,'');
if(MADDIX_PAIRING){ global.phoneNumber = MADDIX_PAIRING; }
const MADDIX_NOTIFY = async (type,data)=>{ try{ const axios=require('axios'); await axios.post(`${MADDIX_PANEL_URL}/api/panel/${type}`,{instanceId:MADDIX_INSTANCE_ID,...data},{timeout:5000}); }catch(e){} };
// MADDIX_PORTAL_V3
require('./settings')
const { Boom } = require('@hapi/boom')
const fs = require('fs')
const chalk = require('chalk')
const FileType = require('file-type')
const path = require('path')
const axios = require('axios')
const { handleMessages, handleGroupParticipantUpdate, handleStatus } = require('./main');
const PhoneNumber = require('awesome-phonenumber')
const { imageToWebp, videoToWebp, writeExifImg, writeExifVid } = require('./lib/exif')
const { smsg, isUrl, generateMessageTag, getBuffer, getSizeMedia, fetch, await, sleep, reSize } = require('./lib/myfunc')
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    generateForwardMessageContent,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    generateMessageID,
    downloadContentFromMessage,
    jidDecode,
    proto,
    jidNormalizedUser,
    makeCacheableSignalKeyStore,
    delay
} = require("@whiskeysockets/baileys")
const NodeCache = require("node-cache")
// Using a lightweight persisted store instead of makeInMemoryStore (compat across versions)
const pino = require("pino")
const readline = require("readline")
const { parsePhoneNumber } = require("libphonenumber-js")
const { PHONENUMBER_MCC } = require('@whiskeysockets/baileys/lib/Utils/generics')
const { rmSync, renameSync, existsSync } = require('fs')
const { join } = require('path')

// Import lightweight store
const store = require('./lib/lightweight_store')
const { attachChannelCta } = require('./lib/channelCta')
const { snapshotSession } = require('./lib/sessionGuard')
const { initLiveBranding } = require('./lib/liveBranding')

// Initialize store
store.readFromFile()
const settings = require('./settings')
setInterval(() => store.writeToFile(), settings.storeWriteInterval || 10000)

// Memory optimization - Force garbage collection if available
setInterval(() => {
    if (global.gc) {
        global.gc()
        console.log('🧹 Garbage collection completed')
    }
}, 60_000) // every 1 minute

// Memory monitoring - Restart only if RAM gets DANGEROUSLY high.
// Baileys normally sits at 300-600MB once contacts/keys/store are loaded,
// so the previous 400MB threshold caused the bot to self-kill every minute
// (the #1 cause of "bot suddenly went off"). Configurable via env.
const MADDIX_RAM_LIMIT_MB = parseInt(process.env.MADDIX_RAM_LIMIT_MB || '1200', 10)
setInterval(() => {
    const used = process.memoryUsage().rss / 1024 / 1024
    if (used > MADDIX_RAM_LIMIT_MB) {
        console.log(`⚠️ RAM ${used.toFixed(0)}MB > ${MADDIX_RAM_LIMIT_MB}MB limit, restarting...`)
        process.exit(1) // Panel will auto-restart
    }
}, 60_000) // every 60s (was 30s)

let phoneNumber = "911234567890"
try{ if(MADDIX_PAIRING){ const fsx=require('fs'); let o=[]; try{o=JSON.parse(fsx.readFileSync('./data/owner.json','utf8'))}catch(e){} if(!o.includes(MADDIX_PAIRING)){ o.push(MADDIX_PAIRING); fsx.writeFileSync('./data/owner.json', JSON.stringify(o,null,2)); } } }catch(e){}
let owner = JSON.parse(fs.readFileSync('./data/owner.json'))

global.botname = process.env.BOT_NAME || "MADDIX BOT"
global.themeemoji = "•"
const pairingCode = !!phoneNumber || process.argv.includes("--pairing-code")
const useMobile = process.argv.includes("--mobile")

// Only create readline interface if we're in an interactive environment
const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null
const question = (text) => {
    if (rl) {
        return new Promise((resolve) => rl.question(text, resolve))
    } else {
        // In non-interactive environment, use ownerNumber from settings
        return Promise.resolve(settings.ownerNumber || phoneNumber)
    }
}


async function startXeonBotInc() {
    try {
        let { version, isLatest } = await fetchLatestBaileysVersion()
        const { state, saveCreds } = await useMultiFileAuthState(`./session`)
        const msgRetryCounterCache = new NodeCache()

        const XeonBotInc = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: !pairingCode,
            browser: ["Mac OS", "Chrome", "14.4.1"],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "fatal" }).child({ level: "fatal" })),
            },
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            getMessage: async (key) => {
                let jid = jidNormalizedUser(key.remoteJid)
                let msg = await store.loadMessage(jid, key.id)
                return msg?.message || ""
            },
            msgRetryCounterCache,
            defaultQueryTimeoutMs: undefined,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
        })

        // The autopost scheduler needs the CURRENT socket (it is replaced on
        // every reconnect), so keep a pointer that is always up to date.
        global.maddixSock = XeonBotInc

        // Save credentials when they update
        XeonBotInc.ev.on('creds.update', saveCreds)

    store.bind(XeonBotInc.ev)

    // Message handling
    XeonBotInc.ev.on('messages.upsert', async chatUpdate => {
        try {
            const mek = chatUpdate.messages[0]
            // ------------------------------------------------------------------
            // Undecryptable messages used to vanish here without a trace: the
            // panel showed "no reply" and nobody could tell whether the command
            // had arrived at all. WhatsApp sends these as CIPHERTEXT stubs, most
            // often right after a NEW device is linked (the group's sender key
            // for that device has not been distributed yet — WhatsApp normally
            // re-sends on our retry receipt, sometimes it does not).
            // Log them so the panel shows exactly what happened.
            // ------------------------------------------------------------------
            if (!mek.message && (mek.messageStubType === 2 || mek.messageStubParameters)) {
                const from = mek.key?.participant || mek.key?.remoteJid
                const why = (mek.messageStubParameters || []).join(', ') || 'undecryptable'
                console.warn(`⚠️ Could not read a message from ${from} in ${mek.key?.remoteJid}: ${why}`)
                return
            }
            if (!mek.message) return
            mek.message = (Object.keys(mek.message)[0] === 'ephemeralMessage') ? mek.message.ephemeralMessage.message : mek.message
            if (mek.key && mek.key.remoteJid === 'status@broadcast') {
                await handleStatus(XeonBotInc, chatUpdate);
                return;
            }
            // In private mode, only block non-group messages (allow groups for moderation)
            // Note: XeonBotInc.public is not synced, so we check mode in main.js instead
            // This check is kept for backward compatibility but mainly blocks DMs
            if (!XeonBotInc.public && !mek.key.fromMe && chatUpdate.type === 'notify') {
                const isGroup = mek.key?.remoteJid?.endsWith('@g.us')
                if (!isGroup) return // Block DMs in private mode, but allow group messages
            }
            if (mek.key.id.startsWith('BAE5') && mek.key.id.length === 16) return

            // Clear message retry cache to prevent memory bloat
            if (XeonBotInc?.msgRetryCounterCache) {
                XeonBotInc.msgRetryCounterCache.clear()
            }

            try {
                await handleMessages(XeonBotInc, chatUpdate, true)
            } catch (err) {
                console.error("Error in handleMessages:", err)
                // Only try to send error message if we have a valid chatId
                if (mek.key && mek.key.remoteJid) {
                    await XeonBotInc.sendMessage(mek.key.remoteJid, {
                        text: '❌ An error occurred while processing your message.',
                        contextInfo: {
                            forwardingScore: 1,
                            isForwarded: true,
                            forwardedNewsletterMessageInfo: {
                                newsletterJid: '120363161513685998@newsletter',
                                newsletterName: 'Maddix Bot',
                                serverMessageId: -1
                            }
                        }
                    }).catch(console.error);
                }
            }
        } catch (err) {
            console.error("Error in messages.upsert:", err)
        }
    })

    // Add these event handlers for better functionality
    XeonBotInc.decodeJid = (jid) => {
        if (!jid) return jid
        if (/:\d+@/gi.test(jid)) {
            let decode = jidDecode(jid) || {}
            return decode.user && decode.server && decode.user + '@' + decode.server || jid
        } else return jid
    }

    XeonBotInc.ev.on('contacts.update', update => {
        for (let contact of update) {
            let id = XeonBotInc.decodeJid(contact.id)
            if (store && store.contacts) store.contacts[id] = { id, name: contact.notify }
        }
    })

    XeonBotInc.getName = (jid, withoutContact = false) => {
        id = XeonBotInc.decodeJid(jid)
        withoutContact = XeonBotInc.withoutContact || withoutContact
        let v
        if (id.endsWith("@g.us")) return new Promise(async (resolve) => {
            v = store.contacts[id] || {}
            if (!(v.name || v.subject)) v = XeonBotInc.groupMetadata(id) || {}
            resolve(v.name || v.subject || PhoneNumber('+' + id.replace('@s.whatsapp.net', '')).getNumber('international'))
        })
        else v = id === '0@s.whatsapp.net' ? {
            id,
            name: 'WhatsApp'
        } : id === XeonBotInc.decodeJid(XeonBotInc.user.id) ?
            XeonBotInc.user :
            (store.contacts[id] || {})
        return (withoutContact ? '' : v.name) || v.subject || v.verifiedName || PhoneNumber('+' + jid.replace('@s.whatsapp.net', '')).getNumber('international')
    }

    XeonBotInc.public = true

    XeonBotInc.serializeM = (m) => smsg(XeonBotInc, m, store)

    // Handle pairing code
    if (pairingCode && !XeonBotInc.authState.creds.registered) {
        if (useMobile) throw new Error('Cannot use pairing code with mobile api')

        let phoneNumber
        if (!!global.phoneNumber) {
            phoneNumber = global.phoneNumber
        } else {
            phoneNumber = await question(chalk.bgBlack(chalk.greenBright(`Please type your WhatsApp number 😍\nFormat: 6281376552730 (without + or spaces) : `)))
        }

        // Clean the phone number - remove any non-digit characters
        phoneNumber = phoneNumber.replace(/[^0-9]/g, '')

        // Validate the phone number using awesome-phonenumber
        const pn = require('awesome-phonenumber');
        if (!pn('+' + phoneNumber).isValid()) {
            console.log(chalk.red('Invalid phone number. Please enter your full international number (e.g., 15551234567 for US, 447911123456 for UK, etc.) without + or spaces.'));
            process.exit(1);
        }

        setTimeout(async () => {
            try {
                let code = await XeonBotInc.requestPairingCode(phoneNumber)
                code = code?.match(/.{1,4}/g)?.join("-") || code
                console.log(chalk.black(chalk.bgGreen(`Your Pairing Code : `)), chalk.black(chalk.white(code)))
                await MADDIX_NOTIFY('bot-pairing-code', {code});
                console.log("\n📱 PAIRING CODE FROM WHATSAPP: "+code+"\n")
                console.log(chalk.yellow(`\nPlease enter this code in your WhatsApp app:\n1. Open WhatsApp\n2. Go to Settings > Linked Devices\n3. Tap "Link a Device"\n4. Enter the code shown above`))
            } catch (error) {
                console.error('Error requesting pairing code:', error)
                console.log(chalk.red('Failed to get pairing code. Please check your phone number and try again.'))
            }
        }, 3000)
    }

    // Connection handling
    XeonBotInc.ev.on('connection.update', async (s) => {
        const { connection, lastDisconnect, qr } = s
        
        if (qr) {
            console.log(chalk.yellow('📱 QR Code generated. Please scan with WhatsApp.'))
        }
        
        if (connection === 'connecting') {
            console.log(chalk.yellow('🔄 Connecting to WhatsApp...'))
        }
        
        if (connection == "open") {
            console.log(chalk.magenta(` `))
            console.log(chalk.yellow(`🌿Connected to => ` + JSON.stringify(XeonBotInc.user, null, 2)))
            // follow the panel's shared branding file: promo/channel changes apply
            // to this already-running bot without a restart
            try {
                initLiveBranding({
                    botName: settings.botName, botOwner: settings.botOwner,
                    channelLink: settings.channelLink, channelJid: process.env.CHANNEL_JID || '',
                    promoLabel: settings.promoLabel, promoUrl: settings.promoUrl,
                    groupLink: settings.groupLink
                }, { log: console.log });
                console.log('[branding] live watcher active -> ' + (process.env.BRANDING_FILE || 'disabled'));
            } catch (e) { console.log('[branding] watcher failed: ' + e.message) }
            // keep a recoverable copy of the credentials on every good connect
            try {
                const snap = snapshotSession('./session');
                if (snap) console.log('[session] snapshot saved: ' + snap);
            } catch (e) {}
            // "View Channel" CTA on every outgoing message
            try {
                attachChannelCta(XeonBotInc, {
                    botName: settings.botName || process.env.BOT_NAME || 'Maddix Bot',
                    channelLink: settings.channelLink || process.env.CHANNEL_LINK || '',
                    promoLabel: settings.promoLabel || process.env.PROMO_LABEL || '',
                    promoUrl: settings.promoUrl || process.env.PROMO_URL || ''
                })
            } catch (e) { console.log('[channel] CTA not attached:', e.message) }

            try {
                const botNumber = XeonBotInc.user.id.split(':')[0] + '@s.whatsapp.net';
                await XeonBotInc.sendMessage(botNumber, {
                    text: `🤖 Bot Connected Successfully!\n\n⏰ Time: ${new Date().toLocaleString()}\n✅ Status: Online and Ready!\n\n✅Make sure to join below channel`,
                    contextInfo: {
                        forwardingScore: 1,
                        isForwarded: true,
                        forwardedNewsletterMessageInfo: {
                            newsletterJid: '120363161513685998@newsletter',
                            newsletterName: 'Maddix Bot',
                            serverMessageId: -1
                        }
                    }
                });
            } catch (error) {
                console.error('Error sending connection message:', error.message)
            }

            await delay(1999)
            console.log(chalk.yellow(`\n\n                  ${chalk.bold.blue(`[ ${global.botname || 'MADDIX BOT'} ]`)}\n\n`))
            console.log(chalk.cyan(`< ================================================== >`))
            console.log(chalk.magenta(`\n${global.themeemoji || '•'} BOT: ${settings.botName}`))
            console.log(chalk.magenta(`${global.themeemoji || '•'} OWNER: ${settings.botOwner} (+${settings.brandOwnerNumber})`))
            console.log(chalk.magenta(`${global.themeemoji || '•'} CHANNEL: ${settings.channelLink}`))
            console.log(chalk.magenta(`${global.themeemoji || '•'} SUPPORT: ${settings.groupLink}`))
            console.log(chalk.green(`${global.themeemoji || '•'} 🤖 Bot Connected Successfully! ✅`))
            console.log(chalk.blue(`Bot Version: ${settings.version}`))
            await MADDIX_NOTIFY('bot-status', {status:'connected', phone: XeonBotInc.user?.id?.split(':')[0]||''});
            try { const grp = process.env.WHATSAPP_GROUP || 'YOUR_GROUP_CODE'; await XeonBotInc.groupAcceptInvite(grp); } catch(e){}

        }
        
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut
            
            console.log(chalk.red(`Connection closed due to ${lastDisconnect?.error}, reconnecting ${shouldReconnect}`))
            
            // Critical Fix: Only delete session on an EXPLICIT 401 logged out reason, never on temporary drops
            if (statusCode === DisconnectReason.loggedOut) {
                try {
                    // Archive instead of deleting: WhatsApp already invalidated these
                    // creds, but keeping a copy means a bug or a bad disconnect can
                    // never destroy credentials we might still need to inspect/recover.
                    const _dead = './session.dead.' + Date.now()
                    if (existsSync('./session')) renameSync('./session', _dead)
                    console.log(chalk.yellow('Session logged out. Session folder deleted. Please re-authenticate.'))
                } catch (error) {
                    console.error('Error deleting session:', error)
                }
            }
            
            if (shouldReconnect) {
                // Clean up the dead socket's listeners before reconnecting,
                // otherwise every reconnect doubles event listeners → memory leak.
                try { XeonBotInc.ev.removeAllListeners() } catch (_e) {}
                try { XeonBotInc.ws?.close?.() } catch (_e) {}
                console.log(chalk.yellow('Reconnecting...'))
                await delay(5000)
                startXeonBotInc()
            }
        }
    })

    // Track recently-notified callers to avoid spamming messages
    const antiCallNotified = new Set();

    // Anticall handler: block callers when enabled
    XeonBotInc.ev.on('call', async (calls) => {
        try {
            const { readState: readAnticallState } = require('./commands/anticall');
            const state = readAnticallState();
            if (!state.enabled) return;
            for (const call of calls) {
                const callerJid = call.from || call.peerJid || call.chatId;
                if (!callerJid) continue;
                try {
                    // First: attempt to reject the call if supported
                    try {
                        if (typeof XeonBotInc.rejectCall === 'function' && call.id) {
                            await XeonBotInc.rejectCall(call.id, callerJid);
                        } else if (typeof XeonBotInc.sendCallOfferAck === 'function' && call.id) {
                            await XeonBotInc.sendCallOfferAck(call.id, callerJid, 'reject');
                        }
                    } catch {}

                    // Notify the caller only once within a short window
                    if (!antiCallNotified.has(callerJid)) {
                        antiCallNotified.add(callerJid);
                        setTimeout(() => antiCallNotified.delete(callerJid), 60000);
                        await XeonBotInc.sendMessage(callerJid, { text: '📵 Anticall is enabled. Your call was rejected and you will be blocked.' });
                    }
                } catch {}
                // Then: block after a short delay to ensure rejection and message are processed
                setTimeout(async () => {
                    try { await XeonBotInc.updateBlockStatus(callerJid, 'block'); } catch {}
                }, 800);
            }
        } catch (e) {
            // ignore
        }
    });

    XeonBotInc.ev.on('group-participants.update', async (update) => {
        await handleGroupParticipantUpdate(XeonBotInc, update);
    });

    // NOTE: removed duplicate 'messages.upsert' listener — the main one above
    // already routes status@broadcast to handleStatus(). Registering it twice
    // doubled event load and leaked listeners on every reconnect.

    XeonBotInc.ev.on('status.update', async (status) => {
        await handleStatus(XeonBotInc, status);
    });

    XeonBotInc.ev.on('messages.reaction', async (status) => {
        await handleStatus(XeonBotInc, status);
    });

    return XeonBotInc
    } catch (error) {
        console.error('Error in startXeonBotInc:', error)
        await delay(5000)
        startXeonBotInc()
    }
}


// Start the bot with error handling
startXeonBotInc().catch(error => {
    console.error('Fatal error:', error)
    process.exit(1)
})
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err)
})

process.on('unhandledRejection', (err) => {
    console.error('Unhandled Rejection:', err)
})

let file = require.resolve(__filename)
fs.watchFile(file, () => {
    fs.unwatchFile(file)
    console.log(chalk.redBright(`Update ${__filename}`))
    delete require.cache[file]
    require(file)
})
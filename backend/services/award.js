// ---------------------------------------------------------------------------
// Free bots.
//
// Two rules from the owner:
//   1. an admin can hand a bot to ANY user for free (no payment, no coin, no
//      Mobile Money reference) — support comps, giveaways, family & friends;
//   2. everybody with role 'admin' gets bots for free themselves.
//
// Everything funnels through awardBot() so both paths share one code path:
//   • POST /api/admin/bot/award      admin -> any user
//   • POST /api/payments/initiate    admin hiring for themselves (skips LivePay)
//   • POST /api/bot/deploy           admin escape hatch, optional target user
//
// Awarded instances are marked {comped, awardedBy, awardNote} and cost 0, so the
// admin panel can show them as FREE instead of pretending they were paid for.
// ---------------------------------------------------------------------------
import { v4 as uuidv4 } from 'uuid';
import Bot from '../models/Bot.js';
import BotInstance from '../models/BotInstance.js';
import User from '../models/User.js';
import { deployBot } from './botDeploy.js';

// 'lifetime' is stored as a very long duration so every existing "days left"
// calculation keeps working without special cases.
export const LIFETIME_DAYS = 36500;

export function normaliseDuration(raw, fallback = 30) {
  if (raw === 'lifetime' || raw === 'forever' || raw === 'never' || raw === 0) {
    return { durationDays: LIFETIME_DAYS, lifetime: true };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { durationDays: fallback, lifetime: false };
  if (n >= LIFETIME_DAYS) return { durationDays: LIFETIME_DAYS, lifetime: true };
  return { durationDays: Math.min(Math.round(n), LIFETIME_DAYS), lifetime: false };
}

export function expiryFor(durationDays) {
  return new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);
}

/** Find a user by id, email or username — the panel sends whichever it has. */
export async function resolveUser({ userId, email, username }) {
  if (userId) {
    const byId = await User.findById(userId).catch(() => null);
    if (byId) return byId;
  }
  if (email) {
    const byEmail = await User.findOne({ email: String(email).trim().toLowerCase() });
    if (byEmail) return byEmail;
  }
  if (username) {
    const byName = await User.findOne({ username: String(username).trim() });
    if (byName) return byName;
  }
  return null;
}

/**
 * Create a free bot instance for `target` and start it.
 *
 * @param {object}  opts
 * @param {object}  opts.actor            User doc doing it (admin) — may be null
 * @param {object}  opts.target           User doc receiving the bot
 * @param {string}  opts.botType          'bot-one' | 'bot-two'
 * @param {string}  opts.instanceName
 * @param {string}  opts.phoneNumber      WhatsApp number the bot will run on
 * @param {number|'lifetime'} opts.durationDays
 * @param {string}  [opts.note]           shown in the bot log / panel
 * @param {Map}     [opts.botInstances]   live process map from app
 * @param {object}  [opts.io]             socket.io
 * @param {string}  [opts.source]         'admin-panel' | 'admin-self' | ...
 */
export async function awardBot({
  actor = null,
  target,
  botType,
  instanceName,
  phoneNumber = '',
  durationDays = 30,
  note = '',
  botInstances = null,
  io = null,
  source = 'admin-panel'
}) {
  if (!target) throw Object.assign(new Error('User not found'), { status: 404 });
  if (!['bot-one', 'bot-two'].includes(botType)) {
    throw Object.assign(new Error('Invalid bot type'), { status: 400 });
  }

  const bot = await Bot.findOne({ botId: botType }).catch(() => null);
  const botLabel = bot?.displayName || (botType === 'bot-one' ? 'Maddix Bot' : 'Maddix Bot Two');

  const { durationDays: days, lifetime } = normaliseDuration(durationDays, bot?.durationDays || 30);

  // Admin accounts are never capped (rule 2); ordinary users still respect the
  // per-account limit so a typo cannot spawn 50 bots on someone's number.
  const isAdminTarget = target.role === 'admin';
  const maxBots = Number(process.env.MAX_BOTS_PER_USER || 10);
  if (!isAdminTarget) {
    const count = await BotInstance.countDocuments({ user: target._id });
    if (count >= maxBots) {
      throw Object.assign(
        new Error(`${target.username} already has ${count} bots (limit ${maxBots}). Raise MAX_BOTS_PER_USER or delete one first.`),
        { status: 409 }
      );
    }
  }

  const instanceId = uuidv4().substring(0, 8).toUpperCase();
  const cleanPhone = String(phoneNumber || '').replace(/[\s\-]/g, '').replace(/^\+/, '');

  const botInstance = new BotInstance({
    instanceId,
    name: instanceName || `${botLabel} (free)`,
    botType,
    user: target._id,
    cost: 0,
    comped: true,
    paidFrom: 'admin',
    awardedBy: actor?._id || null,
    awardNote: note || (actor ? `Free bot awarded by ${actor.username}` : 'Free bot'),
    status: 'pending',
    phoneNumber: cleanPhone,
    durationDays: days,
    lifetime,
    expiresAt: expiryFor(days)
  });

  await botInstance.save();
  await User.findByIdAndUpdate(target._id, { $push: { botInstances: botInstance._id } });

  const who = actor ? `${actor.username} (admin)` : 'admin';
  await botInstance.addLog(
    'warning',
    `🎁 FREE bot — awarded by ${who}. No payment taken (${lifetime ? 'lifetime' : `${days} days`}). ${note}`.trim()
  );

  deployBot(botInstance, botInstances || new Map(), io).catch((err) => {
    console.error(`[AWARD] deploy failed for ${instanceId}:`, err.message);
    botInstance.addLog('error', `Deploy error: ${err.message}`).catch(() => {});
  });

  if (io) {
    io.to(`user:${target._id}`).emit('bot:awarded', {
      instanceId,
      name: botInstance.name,
      botType,
      lifetime,
      durationDays: days,
      source
    });
  }

  return {
    instance: {
      instanceId,
      name: botInstance.name,
      botType,
      status: botInstance.status,
      phoneNumber: cleanPhone,
      cost: 0,
      comped: true,
      lifetime,
      durationDays: days,
      expiresAt: botInstance.expiresAt
    },
    user: {
      _id: target._id,
      username: target.username,
      email: target.email,
      role: target.role
    },
    botLabel
  };
}

export default { awardBot, normaliseDuration, expiryFor, resolveUser, LIFETIME_DAYS };

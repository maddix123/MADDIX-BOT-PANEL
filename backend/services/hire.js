// ---------------------------------------------------------------------------
// Turns a *paid* Payment row into a running bot instance.
//
// Called from three places (webhook, status poller, manual refresh) so it has to
// be idempotent: `payment.botInstance` is written before deployBot() starts, and
// every caller checks it first — a duplicated webhook can never hire twice.
// ---------------------------------------------------------------------------
import { v4 as uuidv4 } from 'uuid';
import BotInstance from '../models/BotInstance.js';
import User from '../models/User.js';
import { deployBot } from './botDeploy.js';

const ctx = { io: null, botInstances: null };

export function setHireContext({ io, botInstances }) {
  ctx.io = io;
  ctx.botInstances = botInstances;
}

export async function fulfilHire(payment) {
  if (!payment || payment.status !== 'success') return null;
  if (payment.botInstance) {
    return BotInstance.findById(payment.botInstance).catch(() => null);
  }

  const maxBots = Number(process.env.MAX_BOTS_PER_USER || 10);
  const count = await BotInstance.countDocuments({ user: payment.user });
  if (count >= maxBots) {
    payment.message = `Paid, but the account already has ${count} bots (limit ${maxBots}). Contact support with reference ${payment.reference}.`;
    await payment.save();
    console.error(`[HIRE] ${payment.reference} paid but user ${payment.user} is at the bot limit`);
    return null;
  }

  const instanceId = uuidv4().substring(0, 8).toUpperCase();
  const botInstance = new BotInstance({
    instanceId,
    name: payment.instanceName,
    botType: payment.botType,
    user: payment.user,
    cost: payment.amount, // kept in UGX now — coins are gone
    status: 'pending',
    phoneNumber: String(payment.phoneNumber).replace(/[\s\-]/g, '').replace(/^\+/, ''),
    durationDays: payment.durationDays,
    expiresAt: new Date(Date.now() + payment.durationDays * 24 * 60 * 60 * 1000)
  });

  await botInstance.save();
  await User.findByIdAndUpdate(payment.user, { $push: { botInstances: botInstance._id } });

  // claim the payment before the (slow) deploy starts
  payment.botInstance = botInstance._id;
  payment.message = `Paid — bot ${instanceId} deployed`;
  await payment.save();

  await botInstance.addLog('success', `Payment received (${payment.currency} ${payment.amount}, ref ${payment.reference}) — starting bot…`);

  deployBot(botInstance, ctx.botInstances || new Map(), ctx.io).catch((err) => {
    console.error(`[HIRE] deploy failed for ${instanceId}:`, err.message);
    botInstance.addLog('error', `Deploy error: ${err.message}`).catch(() => {});
  });

  if (ctx.io) {
    ctx.io.to(`user:${payment.user}`).emit('payment:success', {
      reference: payment.reference,
      instanceId,
      amount: payment.amount,
      currency: payment.currency
    });
  }

  return botInstance;
}

export default { fulfilHire, setHireContext };

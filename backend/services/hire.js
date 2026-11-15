// ---------------------------------------------------------------------------
// Turns a *paid* Payment row into bot time.
//
// Two steps now (the day bank — see services/daybank.js):
//   1. the paid days are credited to the account (the customer owns the TIME),
//   2. the first bot is deployed straight away using the days they asked for
//      (payment.deployDays); anything left over stays in the bank, so "pay for
//      30 days, run two bots of 15" is one payment and two deploys.
//
// Called from three places (webhook, status poller, manual refresh) so it has to
// be idempotent: `payment.credited` guards the credit and `payment.botInstance`
// guards the deploy — a duplicated webhook can never hire twice.
// ---------------------------------------------------------------------------
import { v4 as uuidv4 } from 'uuid';
import BotInstance from '../models/BotInstance.js';
import User from '../models/User.js';
import { deployBot } from './botDeploy.js';
import { credit, spend, expiryFor, MIN_DAYS, round2, formatDays } from './daybank.js';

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
    payment.message = `Paid, but the account already has ${count} bots (limit ${maxBots}). The time is in your day bank — delete a bot and deploy again. Ref ${payment.reference}.`;
    await payment.save();
    console.error(`[HIRE] ${payment.reference} paid but user ${payment.user} is at the bot limit`);
    return null;
  }

  // 1. the money bought DAYS — bank them first so nothing is ever lost
  let bankAfter = null;
  if (!payment.credited) {
    bankAfter = await credit(payment.user, payment.durationDays, 'purchase', {
      payment: payment._id,
      note: `Payment ${payment.reference} (${payment.planName})`
    });
    payment.credited = true;
    await payment.save();
  }

  // 2. how much of that goes to the first bot
  const requested = Number(payment.deployDays);
  const wanted =
    Number.isFinite(requested) && requested >= MIN_DAYS
      ? Math.min(round2(requested), payment.durationDays)
      : payment.durationDays;

  let days = wanted;
  try {
    await spend(payment.user, days, 'deploy', {
      payment: payment._id,
      note: `First bot of payment ${payment.reference}`
    });
  } catch (err) {
    // Days are safely in the bank; the customer can deploy from the dashboard.
    payment.message = `Paid — ${formatDays(payment.durationDays)} days are in your day bank (${err.message})`;
    await payment.save();
    if (ctx.io) ctx.io.to(`user:${payment.user}`).emit('payment:success', { reference: payment.reference, daysBanked: payment.durationDays });
    return null;
  }

  const instanceId = uuidv4().substring(0, 8).toUpperCase();
  const botInstance = new BotInstance({
    instanceId,
    name: payment.instanceName,
    botType: payment.botType,
    user: payment.user,
    cost: payment.amount,
    status: 'pending',
    phoneNumber: String(payment.phoneNumber).replace(/[\s\-]/g, '').replace(/^\+/, ''),
    durationDays: days,
    paidFrom: 'payment',
    expiresAt: expiryFor(days)
  });

  await botInstance.save();
  await User.findByIdAndUpdate(payment.user, { $push: { botInstances: botInstance._id } });

  // claim the payment before the (slow) deploy starts
  payment.botInstance = botInstance._id;
  payment.message = `Paid — ${formatDays(days)} days on bot ${instanceId}`;
  await payment.save();

  const leftover = round2(payment.durationDays - days);
  await botInstance.addLog(
    'success',
    `Payment received (${payment.currency} ${payment.amount}, ref ${payment.reference}) — ` +
      `this bot got ${formatDays(days)} days` +
      (leftover > 0 ? `, ${formatDays(leftover)} days kept in your day bank for more bots.` : '.')
  );

  deployBot(botInstance, ctx.botInstances || new Map(), ctx.io).catch((err) => {
    console.error(`[HIRE] deploy failed for ${instanceId}:`, err.message);
    botInstance.addLog('error', `Deploy error: ${err.message}`).catch(() => {});
  });

  if (ctx.io) {
    ctx.io.to(`user:${payment.user}`).emit('payment:success', {
      reference: payment.reference,
      instanceId,
      amount: payment.amount,
      currency: payment.currency,
      daysDeployed: days,
      daysBanked: leftover
    });
  }

  return botInstance;
}

export default { fulfilHire, setHireContext };

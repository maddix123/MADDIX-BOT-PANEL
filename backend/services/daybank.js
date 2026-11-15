// ---------------------------------------------------------------------------
// Day bank — paid time follows the ACCOUNT, not the bot.
//
// The owner's rules:
//   • pay for 30 days once, then split it however you like: one bot for 30 days,
//     two bots for 15 each, four bots for 7.5 each — it is all the same 30 days;
//   • delete a bot and the time it had left comes back, so you can deploy
//     another bot with it instead of losing what you paid for.
//
// Implementation: User.dayBalance (float, in days) + a Credit ledger row for
// every movement. Spending is atomic (findOneAndUpdate with a $gte guard) so two
// simultaneous deploys can never spend the same days twice.
// ---------------------------------------------------------------------------
import User from '../models/User.js';
import Credit from '../models/Credit.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_DAYS = 0.5; // half a day, the smallest slice we allow
export const MAX_DAYS = 3650; // sanity ceiling

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Whole/fractional days left on an expiry date (0 once it has passed). */
export function daysLeft(expiresAt) {
  if (!expiresAt) return 0;
  const ms = new Date(expiresAt).getTime() - Date.now();
  return ms > 0 ? round2(ms / DAY_MS) : 0;
}

export function expiryFor(days) {
  return new Date(Date.now() + round2(days) * DAY_MS);
}

export function formatDays(days) {
  const d = round2(days);
  if (d === Math.floor(d)) return `${d}`;
  return d.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

export async function balanceOf(userId) {
  const user = await User.findById(userId).select('dayBalance').lean().catch(() => null);
  return round2(user?.dayBalance || 0);
}

async function log({ user, days, reason, balanceAfter, botInstance = null, payment = null, note = '' }) {
  try {
    await Credit.create({ user, days, reason, balanceAfter, botInstance, payment, note });
  } catch (err) {
    console.error('[DAYBANK] ledger write failed:', err.message);
  }
}

/** Add days to an account. */
export async function credit(userId, days, reason, meta = {}) {
  const amount = round2(Math.min(Number(days), MAX_DAYS));
  if (!Number.isFinite(amount) || amount <= 0) return balanceOf(userId);

  const user = await User.findByIdAndUpdate(
    userId,
    { $inc: { dayBalance: amount } },
    { new: true }
  );
  if (!user) throw Object.assign(new Error('User not found'), { status: 404 });

  const after = round2(user.dayBalance);
  await log({ user: userId, days: amount, reason, balanceAfter: after, ...meta });
  return after;
}

/** Spend days from an account — refuses if the bank does not cover it. */
export async function spend(userId, days, reason = 'deploy', meta = {}) {
  const amount = round2(days);
  if (!Number.isFinite(amount) || amount < MIN_DAYS) {
    throw Object.assign(
      new Error(`Choose at least ${MIN_DAYS} day (you can use fractions like 7.5)`),
      { status: 400 }
    );
  }

  const user = await User.findOneAndUpdate(
    { _id: userId, dayBalance: { $gte: amount } },
    { $inc: { dayBalance: -amount } },
    { new: true }
  );
  if (!user) {
    const have = await balanceOf(userId);
    throw Object.assign(
      new Error(
        `Not enough days in your account: you asked for ${formatDays(amount)} but only ` +
          `${formatDays(have)} left. Delete a bot to get its remaining days back.`
      ),
      { status: 402, daysAvailable: have }
    );
  }

  const after = round2(user.dayBalance);
  await log({ user: userId, days: -amount, reason, balanceAfter: after, ...meta });
  return after;
}

/**
 * Put a deleted bot's remaining paid time back into the bank.
 * Admin-gifted / comped bots refund nothing (nobody paid for that time).
 */
export async function refundBot(bot, reason = 'refund', note = '') {
  if (!bot) return { days: 0, eligible: false, balance: 0 };

  // Only time that was actually bought counts. Legacy rows (before the day bank)
  // and comped admin bots have no paidFrom marker and refund nothing.
  const paidFor = bot.paidFrom === 'payment' || bot.paidFrom === 'balance';
  const left = daysLeft(bot.expiresAt);
  if (!paidFor || left <= 0) {
    return { days: 0, eligible: paidFor, balance: await balanceOf(bot.user) };
  }

  const balance = await credit(bot.user, left, reason, {
    botInstance: bot._id,
    note: note || `Remaining time from ${bot.name} (${bot.instanceId})`
  });
  return { days: left, eligible: true, balance };
}

export default {
  DAY_MS,
  MIN_DAYS,
  MAX_DAYS,
  round2,
  daysLeft,
  expiryFor,
  formatDays,
  balanceOf,
  credit,
  spend,
  refundBot
};

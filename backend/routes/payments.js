// ---------------------------------------------------------------------------
// Payments API — mobile money (LivePay) replaces the old coin balance.
//
//   POST /api/payments/initiate      { botType, instanceName, phoneNumber, payerPhone, packageId }
//   GET  /api/payments               my recent payments
//   GET  /api/payments/:reference    status (refreshes from LivePay when pending)
//   POST /api/webhooks/livepay       LivePay -> us, HMAC verified
// ---------------------------------------------------------------------------
import express from 'express';
import { body, validationResult } from 'express-validator';
import { authenticate, requireAdmin } from '../middleware/auth.js';
import Payment from '../models/Payment.js';
import Bot from '../models/Bot.js';
import Package from '../models/Package.js';
import BotInstance from '../models/BotInstance.js';
import { syncPayment, isExpired } from '../services/paymentSync.js';
import { fulfilHire } from '../services/hire.js';
import { awardBot } from '../services/award.js';
import {
  collectMoney,
  transactionStatus,
  minAmount,
  currency as cur,
  newReference,
  normalizeMsisdn,
  isValidUgandaNumber,
  detectNetwork,
  verifyWebhook,
  publicWebhookUrl,
  isConfigured,
  normalizeStatus,
  pickStatus,
  LivePayError
} from '../services/livepay.js';

const router = express.Router();

function planFor(bot, pkg) {
  if (pkg && pkg.botType === bot.botId) {
    return { amount: pkg.price, durationDays: pkg.durationDays, planName: `${pkg.name} (${pkg.durationDays} Days)`, packageId: pkg._id };
  }
  const durationDays = bot.durationDays || 30;
  return { amount: bot.cost, durationDays, planName: `Standard Plan (${durationDays} Days)`, packageId: null };
}

router.get('/config', authenticate, (req, res) => {
  res.json({
    configured: isConfigured(),
    currency: cur(),
    minAmount: minAmount(),
    account: isConfigured() ? undefined : null
  });
});

router.post(
  '/initiate',
  authenticate,
  [
    body('botType').isIn(['bot-one', 'bot-two']),
    body('instanceName').trim().isLength({ min: 2, max: 50 }),
    body('phoneNumber').trim().notEmpty(),
    body('payerPhone').trim().notEmpty()
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });

      const { botType, instanceName, phoneNumber, packageId } = req.body;
      const payerPhone = req.body.payerPhone || phoneNumber;

      // ---------------------------------------------------------------------
      // Admins are never charged. Every account with role 'admin' gets its bots
      // for free, straight away — no LivePay prompt, no wallet balance, and it
      // keeps working even if mobile money is not configured at all.
      // ---------------------------------------------------------------------
      if (req.user.role === 'admin') {
        const adminBot = await Bot.findOne({ botId: botType, isActive: true });
        if (!adminBot) return res.status(400).json({ error: 'That bot is not available right now' });

        let adminPkg = null;
        if (packageId && packageId !== 'default') {
          adminPkg = await Package.findById(packageId).catch(() => null);
          if (adminPkg && adminPkg.botType !== botType) adminPkg = null;
        }
        const adminPlan = planFor(adminBot, adminPkg);

        const awarded = await awardBot({
          actor: req.user,
          target: req.user,
          botType,
          instanceName,
          phoneNumber,
          durationDays: adminPlan.durationDays,
          note: `Admin hire (${adminPlan.planName}) — free, no payment`,
          botInstances: req.app.get('botInstances'),
          io: req.app.get('io'),
          source: 'admin-self'
        });

        return res.status(201).json({
          free: true,
          message: 'Admin account — bot deployed free, no payment needed.',
          instance: awarded.instance
        });
      }

      if (!isConfigured()) {
        return res.status(503).json({ error: 'Payments are not configured yet. Please contact support.' });
      }

      if (!isValidUgandaNumber(payerPhone)) {
        return res.status(400).json({ error: `Enter a valid Uganda mobile money number, e.g. +256 7XX XXX XXX` });
      }

      const bot = await Bot.findOne({ botId: botType, isActive: true });
      if (!bot) return res.status(400).json({ error: 'That bot is not available right now' });

      let pkg = null;
      if (packageId && packageId !== 'default') {
        pkg = await Package.findById(packageId);
        if (!pkg || pkg.botType !== botType) return res.status(400).json({ error: 'Invalid package selection' });
      }

      const plan = planFor(bot, pkg);
      const amount = Number(plan.amount);

      if (!Number.isFinite(amount) || amount < minAmount()) {
        return res.status(400).json({
          error: `This plan's price (${cur()} ${plan.amount}) is below the mobile money minimum of ${cur()} ${minAmount()}. Ask the admin to set a price.`
        });
      }

      const existing = await BotInstance.countDocuments({ user: req.user._id });
      if (existing >= Number(process.env.MAX_BOTS_PER_USER || 10)) {
        return res.status(400).json({ error: 'Maximum bot limit reached' });
      }

      // Re-use a still-pending identical attempt instead of spamming prompts.
      const recent = await Payment.findOne({
        user: req.user._id,
        status: 'pending',
        amount,
        botType,
        createdAt: { $gte: new Date(Date.now() - 120000) }
      });
      if (recent && !isExpired(recent)) {
        return res.json({ payment: recent, reused: true, message: 'A payment prompt is already waiting on your phone.' });
      }

      const reference = newReference('MB');
      const msisdn = normalizeMsisdn(payerPhone);
      const network = detectNetwork(msisdn);

      const payment = await Payment.create({
        reference,
        user: req.user._id,
        purpose: 'hire',
        botType,
        instanceName,
        phoneNumber,
        payerMsisdn: msisdn,
        packageId: plan.packageId,
        planName: plan.planName,
        durationDays: plan.durationDays,
        // Optional: how much of the paid time goes to the FIRST bot. Everything
        // left over is banked so the customer can deploy more bots with it
        // (pay for 30 days, run 2 x 15 or 4 x 7.5).
        deployDays: (() => {
          const want = Number(req.body.days);
          if (!Number.isFinite(want) || want <= 0) return null;
          return Math.min(want, plan.durationDays);
        })(),
        amount,
        currency: cur(),
        network,
        status: 'pending',
        message: 'Waiting for you to approve the prompt on your phone'
      });

      try {
        const result = await collectMoney({
          phoneNumber: msisdn,
          amount,
          reference,
          description: `Maddix ${bot.displayName} - ${plan.planName}`,
          network,
          idempotencyKey: reference
        });
        payment.internalReference = result.internal_reference || result.internalReference || null;
        payment.provider = result.network || network;
        if (result.message) payment.message = result.message;
        await payment.save();
      } catch (err) {
        payment.status = 'failed';
        payment.message = err.message;
        await payment.save();
        const status = err instanceof LivePayError && err.status ? (err.status >= 500 ? 502 : 400) : 502;
        return res.status(status).json({ error: `Payment could not be started: ${err.message}`, reference });
      }

      res.status(201).json({
        payment,
        message: `Approve the ${cur()} ${amount} mobile money prompt on ${msisdn}`
      });
    } catch (err) {
      console.error('Payment initiate error:', err);
      res.status(500).json({ error: 'Failed to start payment' });
    }
  }
);

router.get('/', authenticate, async (req, res) => {
  try {
    const payments = await Payment.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(25);
    res.json({ payments });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load payments' });
  }
});

router.get('/:reference', authenticate, async (req, res) => {
  try {
    const payment = await Payment.findOne({ reference: req.params.reference, user: req.user._id });
    if (!payment) return res.status(404).json({ error: 'Payment not found' });

    if (payment.status === 'pending') await syncPayment(payment);

    const instance = payment.botInstance ? await BotInstance.findById(payment.botInstance) : null;
    res.json({
      payment,
      instance: instance
        ? { instanceId: instance.instanceId, status: instance.status, name: instance.name }
        : null
    });
  } catch (err) {
    console.error('Payment status error:', err);
    res.status(500).json({ error: 'Failed to read payment' });
  }
});

router.post('/:reference/refresh', authenticate, async (req, res) => {
  try {
    const payment = await Payment.findOne({ reference: req.params.reference, user: req.user._id });
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    await syncPayment(payment, { force: true });
    res.json({ payment });
  } catch (err) {
    res.status(500).json({ error: 'Failed to refresh payment' });
  }
});

export default router;

// ---------------------------------------------------------------------------
// LivePay -> us. Mounted at /api/webhooks/livepay (no auth, HMAC verified).
// ---------------------------------------------------------------------------
export const webhookRouter = express.Router();

webhookRouter.post('/livepay', async (req, res) => {
  const url = publicWebhookUrl(req);
  const check = verifyWebhook({
    payload: req.body,
    signatureHeader: req.headers['x-webhook-signature'] || req.headers['X-Webhook-Signature'],
    webhookUrl: url
  });

  if (!check.ok) {
    console.warn(`[LIVEPAY WEBHOOK] rejected: ${check.reason} (url=${url})`);
    return res.status(401).json({ error: `Invalid webhook: ${check.reason}` });
  }

  try {
    const payload = req.body || {};
    const reference = payload.customer_reference;
    const payment = reference ? await Payment.findOne({ reference }) : null;

    if (!payment) {
      console.warn(`[LIVEPAY WEBHOOK] unknown reference ${reference}`);
      return res.status(200).json({ received: true, matched: false });
    }

    payment.webhookPayload = payload;
    payment.internalReference = payload.internal_reference || payment.internalReference;
    payment.provider = payload.provider || payment.provider;
    payment.providerTransactionId = payload.provider_transaction_id || payment.providerTransactionId;
    if (payload.charge) payment.charge = Number(payload.charge) || payment.charge;
    if (payload.message) payment.message = payload.message;

    const state = normalizeStatus(payload.status || pickStatus(payload));
    if (state === 'success' && payment.status !== 'success') {
      // A signed "success" is a claim, not proof — LivePay's own transaction
      // record is the source of truth. Without this check a webhook that claims
      // success on a collection the provider later refused (expired, cancelled,
      // never approved) still deployed a free bot.
      let providerState = null;
      try {
        const data = await transactionStatus(payment.reference);
        providerState = normalizeStatus(pickStatus(data));
        if (data?.internal_reference) payment.internalReference = data.internal_reference;
        if (data?.provider_transaction_id) payment.providerTransactionId = data.provider_transaction_id;
        if (data?.charge) payment.charge = Number(data.charge) || payment.charge;
        if (data?.message) payment.message = data.message;
      } catch (err) {
        if (!(err instanceof LivePayError && err.status === 404)) {
          console.warn(`[LIVEPAY WEBHOOK] ${reference}: could not confirm with LivePay — ${err.message}`);
        }
      }

      if (providerState === 'failed') {
        payment.status = 'failed';
        payment.message = `Provider reports ${payment.message || 'payment failed'} — not credited.`;
        await payment.save();
        console.warn(`[LIVEPAY WEBHOOK] ${reference} claimed success but LivePay says FAILED — not credited`);
        return res.status(200).json({ received: true, matched: true, credited: false, reason: 'provider-failed' });
      }

      if (providerState !== 'success') {
        // not confirmed yet: leave it pending so the poller settles it later
        await payment.save();
        console.warn(`[LIVEPAY WEBHOOK] ${reference} claimed success but LivePay has not confirmed (state=${providerState}) — waiting`);
        return res.status(200).json({ received: true, matched: true, credited: false, reason: 'unconfirmed' });
      }

      payment.status = 'success';
      payment.paidAt = new Date();
      await payment.save();
      await fulfilHire(payment);
      console.log(`[LIVEPAY WEBHOOK] ${reference} paid ${payment.currency} ${payment.amount} (confirmed by LivePay) — bot deployed`);
    } else if (state === 'failed' && payment.status === 'pending') {
      payment.status = 'failed';
      await payment.save();
      console.log(`[LIVEPAY WEBHOOK] ${reference} failed: ${payload.message || 'no reason given'}`);
    } else {
      await payment.save();
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error('[LIVEPAY WEBHOOK] error:', err);
    res.status(500).json({ error: 'Webhook handling failed' });
  }
});

// ---------------------------------------------------------------------------
// Admin: transaction ledger (live from LivePay when the API is reachable)
// ---------------------------------------------------------------------------
export const adminPaymentsRouter = express.Router();

adminPaymentsRouter.get('/payments', authenticate, requireAdmin, async (req, res) => {
  try {
    const payments = await Payment.find()
      .sort({ createdAt: -1 })
      .limit(100)
      .populate('user', 'username email');
    const paid = await Payment.aggregate([
      { $match: { status: 'success' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);
    res.json({
      payments,
      stats: { revenue: paid[0]?.total || 0, successful: paid[0]?.count || 0, currency: cur() }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load payments' });
  }
});

adminPaymentsRouter.get('/payments/balance', authenticate, requireAdmin, async (req, res) => {
  try {
    const { checkBalance } = await import('../services/livepay.js');
    const data = await checkBalance();
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

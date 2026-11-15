import express from 'express';
import { v4 as uuidv4 } from 'uuid';
import { body, validationResult } from 'express-validator';
import { authenticate } from '../middleware/auth.js';
import Bot from '../models/Bot.js';
import User from '../models/User.js';
import BotInstance from '../models/BotInstance.js';
import Package from '../models/Package.js';
import { deployBot, stopBot, restartBot } from '../services/botDeploy.js';
import { resolveUser, normaliseDuration } from '../services/award.js';
import { balanceOf, spend, refundBot, expiryFor, formatDays, MIN_DAYS, round2 } from '../services/daybank.js';

const router = express.Router();

router.get('/available', authenticate, async (req, res) => {
  try {
    const bots = await Bot.find({ isActive: true });
    res.json({ bots });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get bots' });
  }
});

router.get('/packages', authenticate, async (req, res) => {
  try {
    const packages = await Package.find().sort({ price: 1 });
    res.json({ packages });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get packages' });
  }
});

// ---------------------------------------------------------------------------
// Manual deploy — ADMIN ONLY.
//
// Customers no longer deploy for free (or with coins): a hire starts at
// POST /api/payments/initiate, and the bot is created by services/hire.js once
// LivePay confirms the mobile money payment. This endpoint stays as an escape
// hatch for the admin (comped accounts, support fixes).
// ---------------------------------------------------------------------------
router.post('/deploy', authenticate, [
  body('botType').isIn(['bot-one', 'bot-two']),
  body('instanceName').trim().isLength({ min: 2, max: 50 }),
  body('phoneNumber').trim().notEmpty().matches(/^\+?[0-9\s\-]{10,20}$/)
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });

    if (req.user.role !== 'admin') {
      return res.status(402).json({
        error: 'Payment required',
        message: 'Hiring a bot is paid for with mobile money. Use POST /api/payments/initiate.',
        next: '/api/payments/initiate'
      });
    }

    const { botType, instanceName, phoneNumber, packageId } = req.body;

    // An admin may deploy for somebody else: pass userId / email / username.
    // Without one the bot belongs to the admin themselves. Either way nothing
    // is charged — this endpoint only exists for admins.
    const wantsTarget = req.body.userId || req.body.email || req.body.username;
    let user = await User.findById(req.user._id);
    if (wantsTarget) {
      user = await resolveUser({ userId: req.body.userId, email: req.body.email, username: req.body.username });
      if (!user) return res.status(404).json({ error: 'Target user not found' });
    }

    const bot = await Bot.findOne({ botId: botType });
    if (!bot) return res.status(400).json({ error: 'Invalid bot type' });

    let finalCost = bot.cost;
    let finalDuration = bot.durationDays || 30;
    let packageName = `Standard Plan (${finalDuration} Days)`;
    let isLifetime = false;

    if (packageId && packageId !== 'default') {
      const pkg = await Package.findById(packageId);
      if (pkg && pkg.botType === botType) {
        finalCost = pkg.price;
        finalDuration = pkg.durationDays;
        packageName = `${pkg.name} (${finalDuration} Days)`;
      } else {
        return res.status(400).json({ error: 'Invalid package selection' });
      }
    }

    // Optional explicit duration (a number of days, or 'lifetime').
    if (req.body.durationDays !== undefined) {
      const nd = normaliseDuration(req.body.durationDays, finalDuration);
      finalDuration = nd.durationDays;
      isLifetime = nd.lifetime;
      packageName = nd.lifetime ? 'Lifetime' : `${finalDuration} days`;
    }

    // Ordinary users keep the cap; admin accounts are exempt (free-bot rule).
    const userBotCount = await BotInstance.countDocuments({ user: user._id });
    if (user.role !== 'admin' && userBotCount >= (process.env.MAX_BOTS_PER_USER || 10)) {
      return res.status(400).json({ error: 'Maximum bot limit reached' });
    }

    const instanceId = uuidv4().substring(0, 8).toUpperCase();
    const botInstance = new BotInstance({
      instanceId,
      name: instanceName,
      botType,
      user: user._id,
      cost: 0,
      comped: true,
      paidFrom: 'admin',
      awardedBy: req.user._id,
      awardNote: `Admin deploy by ${req.user.username}${wantsTarget ? ` for ${user.username}` : ''}`,
      status: 'pending',
      phoneNumber: phoneNumber.replace(/[\s\-]/g, '').replace(/^\+/, ''),
      durationDays: finalDuration,
      lifetime: isLifetime,
      expiresAt: new Date(Date.now() + finalDuration * 24 * 60 * 60 * 1000)
    });

    await botInstance.save();
    await User.findByIdAndUpdate(user._id, { $push: { botInstances: botInstance._id } });
    await botInstance.addLog(
      'warning',
      `🎁 FREE bot — manual admin deploy, no payment taken (${bot.displayName}, ${packageName})` +
        (wantsTarget ? `, for ${user.username}.` : '.')
    );

    const io = req.app.get('io');
    const botInstances = req.app.get('botInstances');

    deployBot(botInstance, botInstances, io).catch(err => {
      console.error('Deploy error:', err);
    });

    res.status(201).json({
      message: 'Bot deployment started',
      instance: {
        instanceId: botInstance.instanceId,
        name: botInstance.name,
        botType: botInstance.botType,
        status: botInstance.status,
        cost: botInstance.cost,
        comped: true,
        durationDays: botInstance.durationDays,
        expiresAt: botInstance.expiresAt,
        owner: { username: user.username, email: user.email }
      }
    });
  } catch (err) {
    console.error('Deploy route error:', err);
    res.status(500).json({ error: 'Failed to deploy bot' });
  }
});

// ---------------------------------------------------------------------------
// Deploy using days already paid for (the day bank).
//
//   POST /api/bot/from-days { botType, instanceName, phoneNumber, days }
//
// This is how one payment becomes several bots: pay for 30 days, then deploy
// two bots of 15 (or four of 7.5, or one of 30). The days are taken out of the
// bank, so the same time can never be used twice.
// ---------------------------------------------------------------------------
router.post('/from-days', authenticate, [
  body('botType').isIn(['bot-one', 'bot-two']),
  body('instanceName').trim().isLength({ min: 2, max: 50 }),
  body('phoneNumber').trim().notEmpty().matches(/^\+?[0-9\s\-]{10,20}$/)
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });

    const { botType, instanceName, phoneNumber } = req.body;
    const available = await balanceOf(req.user._id);
    if (available < MIN_DAYS) {
      return res.status(402).json({
        error: 'You have no paid days left to deploy with. Hire a plan first — or delete a bot to get its remaining days back.',
        daysAvailable: available
      });
    }

    const requested = req.body.days === undefined || req.body.days === '' ? available : round2(req.body.days);
    if (!Number.isFinite(requested) || requested < MIN_DAYS) {
      return res.status(400).json({ error: `Enter at least ${MIN_DAYS} days (fractions allowed, e.g. 7.5)` });
    }
    if (requested > available) {
      return res.status(400).json({ error: `You only have ${formatDays(available)} days left`, daysAvailable: available });
    }

    const bot = await Bot.findOne({ botId: botType, isActive: true });
    if (!bot) return res.status(400).json({ error: 'That bot is not available right now' });

    const limiting = req.user.role === 'admin' ? Infinity : Number(process.env.MAX_BOTS_PER_USER || 10);
    const count = await BotInstance.countDocuments({ user: req.user._id });
    if (count >= limiting) {
      return res.status(400).json({ error: `Maximum bot limit reached (${limiting}). Delete a bot — its remaining days come back to your account.` });
    }

    const days = requested;
    await spend(req.user._id, days, 'deploy', { note: `Deployed ${instanceName}` });

    const instanceId = uuidv4().substring(0, 8).toUpperCase();
    const botInstance = new BotInstance({
      instanceId,
      name: instanceName,
      botType,
      user: req.user._id,
      cost: 0,
      status: 'pending',
      phoneNumber: phoneNumber.replace(/[\s\-]/g, '').replace(/^\+/, ''),
      durationDays: days,
      paidFrom: 'balance',
      expiresAt: expiryFor(days)
    });

    await botInstance.save();
    await User.findByIdAndUpdate(req.user._id, { $push: { botInstances: botInstance._id } });
    await botInstance.addLog('info', `Deployed from your paid time — ${formatDays(days)} days taken from your day bank.`);

    const io = req.app.get('io');
    const botInstances = req.app.get('botInstances');
    deployBot(botInstance, botInstances, io).catch((err) => console.error('Deploy error:', err));

    const remaining = await balanceOf(req.user._id);
    res.status(201).json({
      message: `Bot deployed with ${formatDays(days)} days`,
      daysUsed: days,
      daysLeft: remaining,
      instance: {
        instanceId,
        name: botInstance.name,
        botType,
        status: botInstance.status,
        durationDays: days,
        expiresAt: botInstance.expiresAt,
        paidFrom: 'balance'
      }
    });
  } catch (err) {
    console.error('Deploy-from-days error:', err);
    res.status(err.status || 500).json({ error: err.message || 'Failed to deploy bot' });
  }
});

router.get('/instance/:instanceId', authenticate, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({
      instanceId: req.params.instanceId,
      user: req.user._id
    });
    if (!bot) return res.status(404).json({ error: 'Bot not found' });
    res.json({ bot });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get bot' });
  }
});

router.post('/restart/:instanceId', authenticate, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId, user: req.user._id });
    if (!bot) return res.status(404).json({ error: 'Bot not found' });

    const io = req.app.get('io');
    const botInstances = req.app.get('botInstances');
    await restartBot(bot, botInstances, io);
    res.json({ message: 'Bot restart initiated' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to restart bot' });
  }
});

router.get('/logs/:instanceId', authenticate, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId, user: req.user._id });
    if (!bot) return res.status(404).json({ error: 'Bot not found' });
    res.json({ logs: bot.logs.slice(-50) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get logs' });
  }
});

router.post('/stop/:instanceId', authenticate, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId, user: req.user._id });
    if (!bot) return res.status(404).json({ error: 'Bot not found' });
    const botInstances = req.app.get('botInstances');
    await stopBot(bot, botInstances);
    res.json({ message: 'Bot stopped' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to stop bot' });
  }
});

router.delete('/:instanceId', authenticate, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId, user: req.user._id });
    if (!bot) return res.status(404).json({ error: 'Bot not found' });
    const botInstances = req.app.get('botInstances');
    const io = req.app.get('io');
    // stop process
    await stopBot(bot, botInstances).catch(()=>{});
    // delete session folder
    try {
      const fs = await import('fs');
      const path = await import('path');
      const { fileURLToPath } = await import('url');
      const __filename = fileURLToPath(import.meta.url);
      const __dirname = path.dirname(__filename);
      const base = path.join(__dirname, '../../bots', bot.botType, 'instances', bot.instanceId);
      if (fs.existsSync(base)) fs.rmSync(base, { recursive: true, force: true });
    } catch(e){}
    // give the unused paid time back to the account before the row disappears
    const refund = await refundBot(bot, 'refund').catch((e) => {
      console.error('Refund error:', e.message);
      return { days: 0, balance: 0 };
    });

    // remove from user
    await User.findByIdAndUpdate(req.user._id, { $pull: { botInstances: bot._id } });
    await BotInstance.deleteOne({ _id: bot._id });
    if (io) {
      io.to(`user:${req.user._id}`).emit('bot:deleted', { instanceId: bot.instanceId, daysRefunded: refund.days, dayBalance: refund.balance });
    }
    res.json({
      success: true,
      message: refund.days > 0
        ? `Bot deleted — ${formatDays(refund.days)} days returned to your account`
        : 'Bot deleted permanently',
      daysRefunded: refund.days,
      dayBalance: refund.balance
    });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Failed to delete bot' });
  }
});

export default router;

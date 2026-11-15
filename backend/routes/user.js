import express from 'express';
import { authenticate } from '../middleware/auth.js';
import User from '../models/User.js';
import BotInstance from '../models/BotInstance.js';
import Payment from '../models/Payment.js';
import { balanceOf, refundBot, daysLeft, formatDays } from '../services/daybank.js';

const router = express.Router();

router.get('/dashboard', authenticate, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).populate('botInstances');
    const activeBots = user.botInstances.filter(b => b.status === 'connected').length;
    const totalBots = user.botInstances.length;

    const spent = await Payment.aggregate([
      { $match: { user: user._id, status: 'success' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);
    const pendingPayments = await Payment.countDocuments({ user: user._id, status: 'pending' });

    const totalDaysLeft = user.botInstances.reduce((sum, b) => sum + daysLeft(b.expiresAt), 0);

    res.json({
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        role: user.role,
        referralCode: user.referralCode,
        // bots annotated with the time each one has left in days
        botInstances: user.botInstances.map((b) => {
          const plain = typeof b.toObject === 'function' ? b.toObject() : b;
          return { ...plain, daysLeft: daysLeft(plain.expiresAt) };
        })
      },
      stats: {
        totalBots,
        activeBots,
        totalSpent: spent[0]?.total || 0,
        payments: spent[0]?.count || 0,
        pendingPayments,
        dayBalance: Math.round((user.dayBalance || 0) * 100) / 100,
        daysOnBots: Math.round(totalDaysLeft * 100) / 100
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

router.delete('/bot/:instanceId', authenticate, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId, user: req.user._id });
    if (!bot) return res.status(404).json({ error: 'Bot not found' });

    const refund = await refundBot(bot, 'refund').catch(() => ({ days: 0, balance: 0 }));

    await User.findByIdAndUpdate(req.user._id, { $pull: { botInstances: bot._id } });
    await BotInstance.findByIdAndDelete(bot._id);

    res.json({
      message: refund.days > 0
        ? `Bot deleted — ${formatDays(refund.days)} days returned to your account`
        : 'Bot deleted',
      daysRefunded: refund.days,
      dayBalance: refund.balance
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete bot' });
  }
});

export default router;

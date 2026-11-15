import express from 'express';
import { authenticate, requireAdmin } from '../middleware/auth.js';
import User from '../models/User.js';
import BotInstance from '../models/BotInstance.js';
import Bot from '../models/Bot.js';
import Package from '../models/Package.js';
import BotPricing from '../models/BotPricing.js';
import Branding from '../models/Branding.js';
import { publishBranding } from '../services/brandingBus.js';
import { normaliseCookies, hasLoginCookies, countCookies } from '../services/cookies.js';
import { stopBot, restartBot } from '../services/botDeploy.js';
import { awardBot, resolveUser } from '../services/award.js';
import { refundBot, balanceOf, formatDays } from '../services/daybank.js';
import Payment from '../models/Payment.js';
import { transactionStatus, normalizeStatus, pickStatus, LivePayError } from '../services/livepay.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const router = express.Router();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


// ==================== BOT BRANDING (admin-settable) ====================
// These are injected as env vars into every bot instance on deploy/restart,
// so the admin controls the bot name, owner and WhatsApp channel from here.
// YouTube cookies live on disk (0600) and are never stored in Mongo or sent back
// to the browser — the UI only learns whether they are present.
const YT_COOKIE_FILE = path.resolve(__dirname, '../../credentials/youtube-cookies.txt');

const DOWNLOAD_HEALTH_FILE = path.resolve(__dirname, '../../credentials/download-health.json');

/**
 * Live cookies can also come from a logged-in browser profile on this box, which
 * never expires (Google rotates the PSIDTS cookies; only the browser refreshes
 * them). Report that first so the panel stops nagging for pastes.
 */
function browserCookieSource() {
  const spec = process.env.YTDLP_COOKIES_FROM_BROWSER || 'chrome:/home/maddix/.config/google-chrome';
  const idx = spec.indexOf(':');
  if (idx < 1) return null;
  const profile = spec.slice(idx + 1);
  try {
    const hasDb = fs.readdirSync(profile).some((e) =>
      /^(Default|Profile )/.test(e) && fs.existsSync(path.join(profile, e, 'Cookies'))
    );
    return hasDb ? spec : null;
  } catch (_) {
    return null;
  }
}

function youtubeCookiesStatus() {
  try {
    const st = fs.statSync(YT_COOKIE_FILE);
    const txt = fs.readFileSync(YT_COOKIE_FILE, 'utf8');
    return {
      set: st.size > 32,
      hasLogin: hasLoginCookies(txt),
      count: countCookies(txt),
      bytes: st.size,
      updatedAt: st.mtime.toISOString(),
      browser: browserCookieSource()
    };
  } catch (_) {
    return { set: false, hasLogin: false, bytes: 0, updatedAt: null, browser: browserCookieSource() };
  }
}

function downloadHealth() {
  try {
    return JSON.parse(fs.readFileSync(DOWNLOAD_HEALTH_FILE, 'utf8'));
  } catch (_) {
    return null;
  }
}

router.get('/branding', authenticate, requireAdmin, async (req, res) => {
  try {
    const branding = await Branding.getBranding();
    res.json({ branding, youtubeCookies: youtubeCookiesStatus(), downloadHealth: downloadHealth() });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load branding' });
  }
});

router.put('/branding', authenticate, requireAdmin, async (req, res) => {
  try {
    const allowed = ['botName', 'botOwner', 'ownerNumber', 'packname', 'author', 'channelLink', 'channelJid', 'promoLabel', 'promoIcon', 'promoUrl', 'groupLink'];
    const branding = await Branding.getBranding();

    for (const field of allowed) {
      if (req.body[field] !== undefined) branding[field] = String(req.body[field]).trim();
    }
    // booleans must not go through String().trim() ('false' would become truthy)
    // ---- several promo links, all appended to every reply ----
    if (Array.isArray(req.body.promoLinks)) {
      if (req.body.promoLinks.length > 12) {
        return res.status(400).json({ error: 'Too many promo links (max 12)' });
      }
      const cleaned = [];
      for (const raw of req.body.promoLinks) {
        if (!raw) continue;
        const url = String(raw.url || '').trim();
        const label = String(raw.label || '').trim();
        const icon = String(raw.icon || '').trim();
        if (!url) continue; // an empty row is simply ignored
        if (!/^https?:\/\//i.test(url)) {
          return res.status(400).json({ error: `Promo link "${label || url}" must start with http:// or https://` });
        }
        if (label.length > 40) return res.status(400).json({ error: 'Promo labels must be 40 characters or less' });
        if (icon.length > 8) return res.status(400).json({ error: 'Promo icons must be 8 characters or less (use an emoji)' });
        cleaned.push({ icon, label, url, enabled: raw.enabled !== false });
      }
      branding.promoLinks = cleaned;

      // keep the legacy single-link fields in step so older bot builds and the
      // promo-as-button path keep working
      const first = cleaned.find((l) => l.enabled !== false) || cleaned[0];
      branding.promoIcon = first ? first.icon : '';
      branding.promoLabel = first ? first.label : '';
      branding.promoUrl = first ? first.url : '';
    }

    if (req.body.promoStyle !== undefined) {
      const style = String(req.body.promoStyle).toLowerCase();
      if (!['fancy', 'plain'].includes(style)) {
        return res.status(400).json({ error: "promoStyle must be 'fancy' or 'plain'" });
      }
      branding.promoStyle = style;
    }
    if (req.body.promoAsButton !== undefined) {
      branding.promoAsButton = req.body.promoAsButton === true || req.body.promoAsButton === 'true';
    }
    if (req.body.songAsDocument !== undefined) {
      branding.songAsDocument = req.body.songAsDocument === true || req.body.songAsDocument === 'true';
    }
    if (req.body.preferFastSongs !== undefined) {
      branding.preferFastSongs = req.body.preferFastSongs === true || req.body.preferFastSongs === 'true';
    }

    // ---- YouTube cookies for .song / .video (optional, admin supplied) ----
    if (typeof req.body.youtubeCookies === 'string' && req.body.youtubeCookies.trim()) {
      // Accept BOTH shapes: a Netscape cookies.txt or a raw "SID=...; SAPISID=..."
      // Cookie header. yt-dlp needs the former, so anything else is converted.
      const text = normaliseCookies(req.body.youtubeCookies);
      if (!text || countCookies(text) < 2) {
        return res.status(400).json({ error: 'No cookies found in that paste' });
      }
      try {
        fs.mkdirSync(path.dirname(YT_COOKIE_FILE), { recursive: true });
        fs.writeFileSync(YT_COOKIE_FILE, text.endsWith('\n') ? text : text + '\n', { mode: 0o600 });
        fs.chmodSync(YT_COOKIE_FILE, 0o600);
        // Verify the new cookies right away, in the background, so the panel can
        // show "working" instead of leaving the admin guessing.
        try {
          const { spawn } = await import('child_process');
          const child = spawn(process.execPath, [path.resolve(__dirname, '../../scripts/ytdlp-healthcheck.js')], {
            detached: true, stdio: 'ignore', env: { ...process.env }
          });
          child.unref();
        } catch (_) {}
      } catch (err) {
        return res.status(500).json({ error: `Could not save cookies: ${err.message}` });
      }
    }
    if (req.body.youtubeCookiesClear === true) {
      try { fs.unlinkSync(YT_COOKIE_FILE); } catch (_) {}
    }

    // Light validation: links must be http(s) so they can't inject junk into the UI
    if (branding.channelJid && !/^[0-9]+@newsletter$/.test(branding.channelJid)) {
      return res.status(400).json({ error: 'channelJid must look like 120363000000000000@newsletter' });
    }
    for (const field of ['channelLink', 'groupLink', 'promoUrl']) {
      const v = branding[field];
      if (v && !/^https?:\/\//i.test(v)) {
        return res.status(400).json({ error: `${field} must start with http:// or https://` });
      }
    }
    // The promo label is operator-chosen text (YouTube, Telegram, "Join us on X"…):
    // keep it short so it can never bloat a message.
    if (branding.promoLabel && branding.promoLabel.length > 40) {
      return res.status(400).json({ error: 'promoLabel is too long (max 40 characters)' });
    }
    // Icon: a couple of emoji, or empty to hide it entirely.
    if (branding.promoIcon && branding.promoIcon.length > 8) {
      return res.status(400).json({ error: 'promoIcon is too long (max 8 characters — use an emoji)' });
    }
    if (branding.ownerNumber && !/^\d{6,15}$/.test(branding.ownerNumber)) {
      return res.status(400).json({ error: 'ownerNumber must be digits only, with country code' });
    }
    if (!branding.botName) return res.status(400).json({ error: 'botName is required' });

    branding.updatedBy = req.user?._id || req.userId;
    await branding.save();

    // Push to every RUNNING bot immediately (no restart) and to every future one,
    // by publishing to the shared file that each bot watches.
    const published = publishBranding(branding);

    res.json({ success: true, branding, published, youtubeCookies: youtubeCookiesStatus(), downloadHealth: downloadHealth() });
  } catch (err) {
    console.error('branding save error:', err);
    res.status(500).json({ error: 'Failed to save branding' });
  }
});

// Run the downloader health-check on demand (Admin -> "Test now").
router.post('/downloads/test', authenticate, requireAdmin, async (req, res) => {
  try {
    const script = path.resolve(__dirname, '../../scripts/ytdlp-healthcheck.js');
    const { execFile } = await import('child_process');
    const out = await new Promise((resolve) => {
      execFile(process.execPath, [script], { timeout: 150000, env: { ...process.env } },
        (_err, stdout, stderr) => resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') }));
    });
    const line = out.stdout.trim().split('\n').filter(Boolean).pop();
    let parsed = null;
    try { parsed = JSON.parse(line); } catch (_) {}
    res.json({
      health: parsed || downloadHealth(),
      raw: (out.stderr || '').slice(-400)
    });
  } catch (err) {
    res.status(500).json({ error: `Health check failed: ${err.message}` });
  }
});

// ==================== STATS ====================
router.get('/stats', authenticate, requireAdmin, async (req, res) => {
  try {
    const stats = {
      users: await User.countDocuments(),
      totalBots: await BotInstance.countDocuments(),
      activeBots: await BotInstance.countDocuments({ status: 'connected' }),
      revenue: await Payment.aggregate([
        { $match: { status: 'success' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]).then(r => r[0]?.total || 0),
      pendingPayments: await Payment.countDocuments({ status: 'pending' })
    };
    res.json({ stats });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

// ==================== USER MANAGEMENT ====================
router.get('/users', authenticate, requireAdmin, async (req, res) => {
  try {
    const users = await User.find().select('-password').sort({ createdAt: -1 });
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get users' });
  }
});

router.put('/user/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const { username, email, role, isActive } = req.body;
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (username) user.username = username;
    if (email) user.email = email;
    if (role) user.role = role;
    if (isActive !== undefined) user.isActive = isActive;

    await user.save();
    res.json({ message: 'User updated successfully', user });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update user' });
  }
});

router.delete('/user/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Stop and delete all bot instances owned by this user
    const instances = await BotInstance.find({ user: user._id });
    const botInstances = req.app.get('botInstances');
    for (const inst of instances) {
      await stopBot(inst, botInstances).catch(() => {});
      try {
        const base = path.join(__dirname, '../../bots', inst.botType, 'instances', inst.instanceId);
        if (fs.existsSync(base)) fs.rmSync(base, { recursive: true, force: true });
      } catch (e) {}
      await BotInstance.deleteOne({ _id: inst._id });
    }

    await User.findByIdAndDelete(req.params.id);
    res.json({ message: 'User and all their bot instances deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// ==================== FREE BOTS (ADMIN AWARDS) ====================

// Give a bot to ANY user for free — no payment, no Mobile Money reference.
//   POST /api/admin/bot/award
//   { userId | email | username, botType, instanceName?, phoneNumber, durationDays? }
// durationDays may be a number or the string 'lifetime'.
router.post('/bot/award', authenticate, requireAdmin, async (req, res) => {
  try {
    const { userId, email, username, botType, instanceName, phoneNumber, durationDays, note } = req.body || {};

    if (!['bot-one', 'bot-two'].includes(botType)) {
      return res.status(400).json({ error: 'Pick a valid bot type (bot-one or bot-two)' });
    }
    const phone = String(phoneNumber || '').replace(/[\s\-]/g, '').replace(/^\+/, '');
    if (!/^[0-9]{9,15}$/.test(phone)) {
      return res.status(400).json({ error: 'Enter the WhatsApp number the bot will run on, e.g. 2567XXXXXXXX' });
    }

    const target = await resolveUser({ userId, email, username });
    if (!target) return res.status(404).json({ error: 'No such user — check the username or email' });

    const result = await awardBot({
      actor: req.user,
      target,
      botType,
      instanceName: (instanceName || '').trim() || undefined,
      phoneNumber: phone,
      durationDays: durationDays === undefined ? 30 : durationDays,
      note: note || '',
      botInstances: req.app.get('botInstances'),
      io: req.app.get('io'),
      source: 'admin-panel'
    });

    res.status(201).json({
      message: `Free bot awarded to ${target.username}`,
      ...result
    });
  } catch (err) {
    console.error('[ADMIN] award bot failed:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to award the bot' });
  }
});

// Who can receive a bot + which bots exist (drives the award form in the panel).
router.get('/award/options', authenticate, requireAdmin, async (req, res) => {
  try {
    const [users, bots] = await Promise.all([
      User.find().select('username email role isActive botInstances').sort({ username: 1 }),
      Bot.find({ isActive: true }).select('botId displayName cost durationDays')
    ]);
    res.json({
      users: users.map((u) => ({
        _id: u._id,
        username: u.username,
        email: u.email,
        role: u.role,
        isActive: u.isActive,
        bots: (u.botInstances || []).length
      })),
      bots,
      durations: [
        { value: 7, label: '7 days' },
        { value: 30, label: '30 days' },
        { value: 90, label: '90 days' },
        { value: 180, label: '180 days' },
        { value: 365, label: '1 year' },
        { value: 'lifetime', label: 'Lifetime (never expires)' }
      ]
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load award options' });
  }
});

// ==================== BOT INSTANCE MONITORING & CONTROLS ====================
router.get('/bots', authenticate, requireAdmin, async (req, res) => {
  try {
    const bots = await BotInstance.find().populate('user', 'username email').sort({ createdAt: -1 });
    res.json({ bots });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get bots' });
  }
});

// ---------------------------------------------------------------------------
// Audit every "success" payment against LivePay. A payment marked paid here but
// failed/unknown at the provider means a bot was deployed without money.
// Report-only by default; ?fix=1 marks the payment failed and notes why.
// ---------------------------------------------------------------------------
router.post('/payments/reconcile', authenticate, requireAdmin, async (req, res) => {
  const fix = String(req.query.fix || req.body?.fix || '') === '1' || req.body?.fix === true;
  try {
    const payments = await Payment.find({ status: { $in: ['success', 'pending'] } })
      .sort({ createdAt: -1 })
      .limit(500);
    const report = [];

    for (const payment of payments) {
      let providerState = null;
      let providerMessage = null;
      try {
        const data = await transactionStatus(payment.reference);
        providerState = normalizeStatus(pickStatus(data));
        providerMessage = data?.message || data?.transaction?.message || null;
      } catch (err) {
        providerState = err instanceof LivePayError && err.status === 404 ? 'not-found' : 'error';
        providerMessage = err.message;
      }

      const mismatch =
        (payment.status === 'success' && providerState !== 'success') ||
        (payment.status === 'pending' && providerState === 'failed');
      if (mismatch && fix) {
        payment.status = 'failed';
        payment.message =
          payment.status === 'pending'
            ? `Reconciled: provider says ${providerState}${providerMessage ? ' (' + providerMessage + ')' : ''}.`
            : `Reconciled: provider says ${providerState}${providerMessage ? ' (' + providerMessage + ')' : ''} — was credited without money.`;
        await payment.save();
      }

      report.push({
        reference: payment.reference,
        amount: payment.amount,
        currency: payment.currency,
        payer: payment.payerMsisdn,
        paidAt: payment.paidAt,
        ourStatus: payment.status,
        providerState,
        providerMessage,
        mismatch,
        fixed: mismatch && fix,
        botInstance: payment.botInstance || null,
        user: payment.user
      });
    }

    const bad = report.filter((r) => r.mismatch);
    console.log(`[RECONCILE] checked ${report.length} paid payments, ${bad.length} mismatch(es)${fix ? ' (fixed)' : ''}`);
    res.json({ success: true, checked: report.length, mismatches: bad.length, fixed: fix, payments: report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/bot/:instanceId/logs', authenticate, requireAdmin, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId });
    if (!bot) return res.status(404).json({ error: 'Bot instance not found' });
    res.json({ logs: bot.logs.slice(-50) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get logs' });
  }
});

router.post('/bot/:instanceId/restart', authenticate, requireAdmin, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId });
    if (!bot) return res.status(404).json({ error: 'Bot instance not found' });

    const io = req.app.get('io');
    const botInstances = req.app.get('botInstances');
    await restartBot(bot, botInstances, io);
    res.json({ message: 'Bot restart initiated successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to restart bot' });
  }
});

router.post('/bot/:instanceId/stop', authenticate, requireAdmin, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId });
    if (!bot) return res.status(404).json({ error: 'Bot instance not found' });

    const botInstances = req.app.get('botInstances');
    await stopBot(bot, botInstances);
    res.json({ message: 'Bot stopped successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to stop bot' });
  }
});

router.delete('/bot/:instanceId', authenticate, requireAdmin, async (req, res) => {
  try {
    const bot = await BotInstance.findOne({ instanceId: req.params.instanceId });
    if (!bot) return res.status(404).json({ error: 'Bot instance not found' });

    const botInstances = req.app.get('botInstances');
    const io = req.app.get('io');

    await stopBot(bot, botInstances).catch(() => {});
    try {
      const base = path.join(__dirname, '../../bots', bot.botType, 'instances', bot.instanceId);
      if (fs.existsSync(base)) fs.rmSync(base, { recursive: true, force: true });
    } catch (e) {}

    // Deleting even from the admin panel gives the customer their unused time
    // back — paid days belong to the account, not to the instance.
    const refund = await refundBot(bot, 'refund', `Bot ${bot.instanceId} deleted by admin`).catch(() => ({ days: 0, balance: 0 }));

    await User.findByIdAndUpdate(bot.user, { $pull: { botInstances: bot._id } });
    await BotInstance.deleteOne({ _id: bot._id });

    if (io) {
      io.to(`user:${bot.user}`).emit('bot:deleted', {
        instanceId: bot.instanceId,
        daysRefunded: refund.days,
        dayBalance: refund.balance
      });
    }

    res.json({
      message: refund.days > 0
        ? `Bot instance deleted — ${formatDays(refund.days)} days returned to the owner's account`
        : 'Bot instance permanently deleted',
      daysRefunded: refund.days,
      dayBalance: refund.balance
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete bot' });
  }
});

// ==================== BOT CONFIGURATION & PRICING ====================
router.get('/bot-pricing', authenticate, requireAdmin, async (req, res) => {
  try {
    // We return bots from the main Bot model as they hold display configurations, prices and default durations
    let pricing = await Bot.find();
    if (pricing.length === 0) {
      // Seed if missing
      await Bot.create([
        {
          botId: 'bot-one',
          name: 'bot-one',
          displayName: 'Maddix Bot One',
          description: 'Full-featured WhatsApp bot with 250+ commands.',
          cost: 5,
          durationDays: 30,
          isActive: true
        },
        {
          botId: 'bot-two',
          name: 'bot-two',
          displayName: 'Maddix Bot Two',
          description: 'Group management focused WhatsApp bot.',
          cost: 5,
          durationDays: 30,
          isActive: true
        }
      ]);
      pricing = await Bot.find();
    }
    res.json({ pricing });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get bot pricing' });
  }
});

router.post('/bot-pricing', authenticate, requireAdmin, async (req, res) => {
  try {
    const { pricing } = req.body; // array of { botId, cost, durationDays, isActive }
    for (const p of pricing) {
      await Bot.findOneAndUpdate(
        { botId: p.botId },
        { 
          cost: parseInt(p.cost), 
          durationDays: parseInt(p.durationDays),
          isActive: p.isActive !== undefined ? p.isActive : true
        },
        { upsert: true }
      );
    }
    res.json({ message: 'Bot prices & durations updated successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update pricing' });
  }
});

// ==================== PACKAGES ====================
router.get('/packages', authenticate, requireAdmin, async (req, res) => {
  try {
    const packages = await Package.find().sort({ createdAt: -1 });
    res.json({ packages });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get packages' });
  }
});

router.post('/packages', authenticate, requireAdmin, async (req, res) => {
  try {
    const { name, botType, price, durationDays } = req.body;
    const pkg = await Package.create({
      name,
      botType,
      price: parseInt(price),
      durationDays: parseInt(durationDays)
    });
    res.json({ message: 'Package created successfully', package: pkg });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create package' });
  }
});

router.delete('/packages/:id', authenticate, requireAdmin, async (req, res) => {
  try {
    await Package.findByIdAndDelete(req.params.id);
    res.json({ message: 'Package deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete package' });
  }
});

export default router;

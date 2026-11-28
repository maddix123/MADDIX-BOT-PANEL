import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { fileURLToPath } from 'url';

import authRoutes from './routes/auth.js';
import userRoutes from './routes/user.js';
import botRoutes from './routes/bot.js';
import adminRoutes from './routes/admin.js';
import paymentsRoutes, { webhookRouter, adminPaymentsRouter } from './routes/payments.js';
import { setHireContext } from './services/hire.js';
import { startPaymentPoller } from './services/paymentPoller.js';
import panelRoutes from './routes/panel.js';
import { setupSocket } from './services/socket.js';
import seed from './utils/seed.js';
import BotInstance from './models/BotInstance.js';
import { ensureBrandingPublished } from './services/brandingBus.js';
import { deployBot } from './services/botDeploy.js';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// pm2 runs this file from backend/, but .env lives at the repo root. Load that
// one explicitly (then any local .env) so every var — LivePay keys included —
// is always picked up, whatever the working directory is.
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
dotenv.config();

// ---------------------------------------------------------------------------
// Last line of defence. This process is the parent of EVERY running bot, so an
// unhandled error here does not just crash a page — it takes every customer's
// bot down with it (pm2 then restarts, bots reconnect, customers see churn).
// Log loudly and keep serving instead of dying.
// ---------------------------------------------------------------------------
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err && err.stack ? err.stack : err);
});

// CLIENT_URL may hold several origins (comma separated): the raw IP, the https
// domain behind Cloudflare, a staging host, …
const ALLOWED_ORIGINS = (process.env.CLIENT_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

// ---------------------------------------------------------------------------
// A domain is OPTIONAL. The panel is meant to be usable the moment it starts,
// at http://SERVER-IP:4000, with nothing else configured. Besides the explicit
// CLIENT_URL allowlist we therefore also accept:
//   • anything at all when CLIENT_URL is unset (fresh install, IP-only setup)
//   • any origin whose host is a bare IP address or localhost  →  http://1.2.3.4:4000
//   • any origin whose host matches the request's Host header   →  a domain or
//     IP that Apache/nginx/Cloudflare is proxying to this same panel
// So adding a domain later can never break the plain IP:PORT access.
// ---------------------------------------------------------------------------
function parseOrigin(origin) {
  try {
    return new URL(origin);
  } catch {
    return null;
  }
}

function isBareHostOrigin(origin) {
  const url = parseOrigin(origin);
  if (!url) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  // IPv4 or IPv6 literal
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function isSameHostAs(origin, hostHeader) {
  if (!hostHeader) return false;
  const url = parseOrigin(origin);
  if (!url) return false;
  return url.host.toLowerCase() === String(hostHeader).toLowerCase();
}

function originAllowed(origin, hostHeader) {
  if (!origin) return true; // curl, server-to-server, same-origin navigations
  if (!ALLOWED_ORIGINS.length) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (isBareHostOrigin(origin)) return true;
  if (isSameHostAs(origin, hostHeader)) return true;
  return false;
}

const app = express();
const server = createServer(app);
const io = new Server(server, {
  cors: {
    origin(origin, cb) {
      if (originAllowed(origin)) return cb(null, true);
      return cb(new Error(`Origin not allowed: ${origin}`));
    },
    credentials: true
  }
});

app.set('io', io);
app.set('botInstances', new Map());

app.use(helmet({ contentSecurityPolicy: false }));
// Only the local Apache reverse proxy is trusted, so X-Forwarded-For cannot be
// spoofed by a remote client (and express-rate-limit stops complaining).
app.set('trust proxy', 'loopback');
// Built per request so the Host header is available for the same-host check.
app.use((req, res, next) =>
  cors({
    origin(origin, cb) {
      if (originAllowed(origin, req.headers.host)) return cb(null, true);
      return cb(new Error(`Origin not allowed: ${origin}`));
    },
    credentials: true
  })(req, res, next)
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  message: { error: 'Too many requests' }
});
app.use('/api/', limiter);

app.use(express.static(path.join(__dirname, '../frontend')));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, '../frontend/index.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, '../frontend/dashboard.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '../frontend/admin.html')));

app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/bot', botRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/admin', adminPaymentsRouter);
app.use('/api/payments', paymentsRoutes);
app.use('/api/webhooks', webhookRouter);   // LivePay -> us (HMAC verified, no auth)
app.use('/api/panel', panelRoutes);

setupSocket(io);
// paid hires are deployed from the webhook / poller, which have no req object
setHireContext({ io, botInstances: app.get('botInstances') });

const PORT = process.env.PORT || 4000;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/maddix_portal_v2';


// ---------------------------------------------------------------------------
// Resume bots after a panel restart / server reboot.
//
// Without this, every bot stayed dead until a human pressed Restart — a reboot
// silently disconnected every customer's number. Any instance that still has a
// WhatsApp session on disk is redeployed automatically; instances whose session
// is gone are marked disconnected so nobody waits on a bot that can never
// reconnect without a fresh pairing.
// ---------------------------------------------------------------------------
const BOT_DIRS = {
  'bot-one': path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bots', 'bot-one'),
  'bot-two': path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bots', 'bot-two')
};

async function resumeBots(io) {
  const RESUMABLE = ['connected', 'connecting', 'waiting_for_pairing'];
  let resumed = 0, skipped = 0;
  const candidates = await BotInstance.find({ status: { $in: RESUMABLE } });

  for (const bot of candidates) {
    const dir = BOT_DIRS[bot.botType];
    if (!dir) continue;
    const creds = path.join(dir, 'instances', bot.instanceId, 'session', 'creds.json');

    if (!fs.existsSync(creds)) {
      bot.status = 'disconnected';
      await bot.save();
      await bot.addLog('warning', 'No WhatsApp session on disk after restart — re-pair required.');
      skipped++;
      continue;
    }
    try {
      await bot.addLog('info', 'Panel restarted — resuming bot from saved session...');
      // deployBot reuses the existing session directory (it never copies over it)
      await deployBot(bot, app.get('botInstances'), io);
      resumed++;
    } catch (err) {
      console.error(`resume failed for ${bot.instanceId}:`, err.message);
      skipped++;
    }
  }
  if (resumed || skipped) {
    console.log(`[RESUME] ${resumed} bot(s) reconnected, ${skipped} need attention`);
  }
}

async function startServer() {
  try {
    await mongoose.connect(MONGO_URI);
    console.log('✅ MongoDB connected');
    await seed();
    await ensureBrandingPublished();
    server.listen(PORT, () => {
      console.log(`✅ Maddix Portal v2 running on port ${PORT}`);
    });
    startPaymentPoller();
    // give the socket layer a moment, then bring bots back
    setTimeout(() => {
      resumeBots(io).catch(e => console.error('[RESUME] error:', e.message));
    }, 3000);
  } catch (err) {
    console.error('Startup error:', err);
    process.exit(1);
  }
}

startServer();

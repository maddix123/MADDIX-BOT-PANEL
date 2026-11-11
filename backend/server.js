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
import panelRoutes from './routes/panel.js';
import { setupSocket } from './services/socket.js';
import seed from './utils/seed.js';
import BotInstance from './models/BotInstance.js';
import { ensureBrandingPublished } from './services/brandingBus.js';
import { deployBot } from './services/botDeploy.js';
import fs from 'fs';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CLIENT_URL || '*', credentials: true }
});

app.set('io', io);
app.set('botInstances', new Map());

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.CLIENT_URL || '*', credentials: true }));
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
app.use('/api/panel', panelRoutes);

setupSocket(io);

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

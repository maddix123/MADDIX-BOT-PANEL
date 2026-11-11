/**
 * Local YouTube downloader built on yt-dlp (installed on the server).
 *
 * Why this exists: .song and .video used to rely on three free public APIs
 * (EliteProTech, Yupra, Okatsu). All three are dead now — 404, DNS timeout and
 * "DEPLOYMENT_DISABLED" — which is what produced the misleading
 * "Download blocked … legal restrictions" message. yt-dlp runs on our own box,
 * so no third party can take the feature away.
 *
 * Requires: `yt-dlp` on PATH (or YTDLP_PATH in the instance .env) + ffmpeg.
 *
 * Everything here fails soft: callers catch and fall back to the old APIs.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Prefer the wrapper that bolts on everything YouTube now demands (PO tokens via
 * bgutil, deno for signature/n-challenge, remote EJS solver). Falls back to a
 * plain yt-dlp if the wrapper isn't there.
 */
function resolveBin() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  for (const c of ['/usr/local/bin/yt-dlp-pot', '/usr/local/bin/yt-dlp']) {
    try { if (fs.existsSync(c)) return c; } catch (_) {}
  }
  return 'yt-dlp';
}
const BIN = resolveBin();
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

/**
 * YouTube refuses datacenter IPs ("Sign in to confirm you're not a bot") unless
 * the request carries account cookies. If a cookies.txt exists we use it;
 * without one, downloads work only for the rare video YouTube still serves to
 * this IP. The panel can write this file (Admin -> Bot Branding -> YouTube cookies).
 */
const COOKIE_CANDIDATES = [
  process.env.YTDLP_COOKIES,
  path.join(__dirname, '..', 'credentials', 'youtube-cookies.txt'),
  '/opt/maddix-portal-v2/credentials/youtube-cookies.txt'
].filter(Boolean);

function cookieArgs() {
  for (const c of COOKIE_CANDIDATES) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).size > 32) return { args: ['--cookies', c], file: c };
    } catch (_) {}
  }
  return { args: [], file: null };
}

function cookiesStatus() {
  for (const c of COOKIE_CANDIDATES) {
    try {
      if (fs.existsSync(c)) {
        const st = fs.statSync(c);
        return { set: st.size > 32, file: c, bytes: st.size, updatedAt: st.mtime.toISOString() };
      }
    } catch (_) {}
  }
  return { set: false, file: COOKIE_CANDIDATES[0] || null };
}

// WhatsApp rejects files over ~64MB; stop before yt-dlp eats the disk.
const MAX_BYTES = 64 * 1024 * 1024;

// Cap parallel downloads so five people typing .song can't fork-bomb the VPS.
const MAX_CONCURRENT = 2;
let active = 0;
const waiting = [];

function withSlot(fn) {
  return new Promise((resolve, reject) => {
    const task = () => {
      active++;
      fn().then(
        (v) => { active--; next(); resolve(v); },
        (e) => { active--; next(); reject(e); }
      );
    };
    const next = () => {
      const t = waiting.shift();
      if (t) t();
    };
    if (active < MAX_CONCURRENT) task();
    else waiting.push(task);
  });
}

/** Run yt-dlp; resolves {stdout, stderr}. Rejects on non-zero exit or timeout. */
function run(args, timeoutMs, log = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error('yt-dlp is not installed on this server (expected /usr/local/bin/yt-dlp)'));
      } else {
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) return resolve({ stdout, stderr });
      const lastErr = stderr.split('\n').filter(Boolean).slice(-2).join(' | ');
      log(`[yt-dlp] exit ${code}: ${lastErr}`);
      const e = new Error(`yt-dlp failed (exit ${code}): ${lastErr || 'no stderr'}`);
      // Classify the failure so the caller can say something useful.
      if (/Sign in to confirm|not a bot/i.test(stderr)) {
        e.reason = 'botCheck';
        e.botCheck = true;
        e.needsCookies = !cookieArgs().file;
      } else if (/Requested format is not available|no video formats found|SABR/i.test(stderr)) {
        e.reason = 'noFormats';
      } else if (/Private video|Video unavailable|removed by the uploader|age-restricted|members-only/i.test(stderr)) {
        e.reason = 'unavailable';
      } else if (/HTTP Error 403/i.test(stderr)) {
        e.reason = 'forbidden';
        e.botCheck = true;
        e.needsCookies = !cookieArgs().file;
      } else {
        e.reason = 'other';
      }
      reject(e);
    });
  });
}

function baseArgs() {
  // --no-simulate is essential: '--print' implies --simulate, which would make
  // yt-dlp print the title and download NOTHING (exit 0, empty temp dir).
  // We deliberately do NOT pass --js-runtimes: forcing a JS runtime changes
  // YouTube's player client and made audio extraction fail with
  // "Requested format is not available" on this server.
  const ck = cookieArgs();
  return [
    '-q', '--no-warnings', '--no-playlist', '--no-progress',
    '--no-cache-dir', '--no-simulate',
    ...ck.args
  ];
}

function pickFile(dir) {
  const files = fs.readdirSync(dir).filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
  if (!files.length) throw new Error('yt-dlp produced no output file (nothing downloaded)');
  return path.join(dir, files[0]);
}

function readAndClean(dir) {
  try {
    const file = pickFile(dir);
    const size = fs.statSync(file).size;
    if (!size) throw new Error('yt-dlp produced an empty file');
    if (size > MAX_BYTES) {
      throw new Error(`file is ${(size / 1048576).toFixed(1)}MB — over the 64MB WhatsApp limit`);
    }
    const buffer = fs.readFileSync(file);
    return { buffer, ext: path.extname(file).slice(1) || 'bin', size };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

/** Download audio for a YouTube URL and return an MP3 buffer. */
async function downloadAudio(url, opts = {}) {
  const { log = () => {}, timeoutMs = 180000 } = opts;
  if (!url) throw new Error('no url given');
  if (!fs.existsSync(FFMPEG) && FFMPEG === 'ffmpeg') {
    // let yt-dlp find it on PATH; only complain if it truly isn't there
  }
  return withSlot(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maddix-audio-'));
    try {
      const audioArgs = (extra) => [
        ...baseArgs(),
        '--print', '%(title)s',
        ...extra,
        '-x', '--audio-format', 'mp3', '--audio-quality', '5',
        '-o', path.join(dir, 'audio.%(ext)s'),
        url
      ];
      let stdout;
      try {
        ({ stdout } = await run(audioArgs([]), timeoutMs, log));
      } catch (err) {
        if (!/format is not available/i.test(err.message)) throw err;
        // some tracks only expose audio via specific clients — try explicit picks
        log('[yt-dlp] retrying audio with explicit bestaudio');
        ({ stdout } = await run(audioArgs(['-f', 'bestaudio/best']), timeoutMs, log));
      }

      const title = stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
      const { buffer, ext, size } = readAndClean(dir);
      log(`[yt-dlp] audio ok: ${size} bytes ${ext} — ${title}`);
      return { buffer, ext, size, title, source: 'yt-dlp' };
    } catch (err) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      throw err;
    }
  });
}

/** Download a video (≤720p mp4) for a YouTube URL and return a buffer. */
async function downloadVideo(url, opts = {}) {
  const { log = () => {}, timeoutMs = 300000, maxHeight = 720 } = opts;
  if (!url) throw new Error('no url given');
  return withSlot(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maddix-video-'));
    try {
      const videoArgs = (extra) => [
        ...baseArgs(),
        '--print', '%(title)s',
        ...extra,
        '--merge-output-format', 'mp4',
        '-o', path.join(dir, 'video.%(ext)s'),
        url
      ];
      let stdout;
      try {
        ({ stdout } = await run(videoArgs([
          '-f', `bv*[height<=${maxHeight}][ext=mp4]+ba[ext=m4a]/bv*[height<=${maxHeight}]+ba/b[ext=mp4]/b`
        ]), timeoutMs, log));
      } catch (err) {
        if (!/format is not available/i.test(err.message)) throw err;
        log('[yt-dlp] retrying video with default format selection');
        ({ stdout } = await run(videoArgs([]), timeoutMs, log));
      }

      const title = stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
      const { buffer, ext, size } = readAndClean(dir);
      log(`[yt-dlp] video ok: ${size} bytes ${ext} — ${title}`);
      return { buffer, ext, size, title, source: 'yt-dlp' };
    } catch (err) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      throw err;
    }
  });
}

/** Cheap health probe used by the panel's doctor screen (no network). */
async function available() {
  try {
    const { stdout } = await run(['--version'], 10000);
    return { ok: true, version: stdout.trim() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { downloadAudio, downloadVideo, available, cookiesStatus, BIN };

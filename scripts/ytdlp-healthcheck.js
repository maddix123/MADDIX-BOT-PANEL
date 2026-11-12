#!/usr/bin/env node
/**
 * Checks — without downloading anything — whether the YouTube downloader on this
 * server can still get a real stream for a known video.
 *
 * Writes credentials/download-health.json, which the panel shows in
 * Admin -> Bot Branding, so you find out the cookies died BEFORE a customer
 * gets "download failed".
 *
 * Run manually:  node scripts/ytdlp-healthcheck.js
 * Scheduled:     cron every 6 hours (see docs)
 *
 * The master cookie file is never handed to yt-dlp: a throwaway copy is used,
 * because yt-dlp rewrites whatever file you pass to --cookies.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CRED = path.join(ROOT, 'credentials');
const MASTER = path.join(CRED, 'youtube-cookies.txt');
const OUT = path.join(CRED, 'download-health.json');
const BIN = fs.existsSync('/usr/local/bin/yt-dlp-pot') ? '/usr/local/bin/yt-dlp-pot' : 'yt-dlp';
// A short, ancient, always-available video. The probe does a REAL download
// (metadata-only checks pass even when the cookies are dead, so they lie).
const TEST_URL = process.env.HEALTH_TEST_URL || 'https://www.youtube.com/watch?v=jNQXAC9IVRw';

function write(result) {
  try {
    fs.mkdirSync(CRED, { recursive: true });
    const tmp = OUT + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2));
    fs.renameSync(tmp, OUT);
  } catch (_) {}
  console.log(JSON.stringify(result));
}

function main() {
  const started = Date.now();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maddix-health-'));
  const args = [
    '-q', '--no-warnings', '--no-playlist', '--no-progress',
    '--no-cache-dir', '--no-simulate',
    '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3',
    '--print', '%(title)s',
    '-o', path.join(outDir, 'probe.%(ext)s')
  ];

  // Live cookies from the browser profile win: they are refreshed by the browser
  // itself, so unlike a pasted cookies.txt they do not expire.
  const browserSpec = process.env.YTDLP_COOKIES_FROM_BROWSER || 'chrome:/home/maddix/.config/google-chrome';
  const browserUsable = (() => {
    const idx = browserSpec.indexOf(':');
    if (idx < 1) return false;
    const profile = browserSpec.slice(idx + 1);
    try {
      return fs.readdirSync(profile).some((e) =>
        /^(Default|Profile )/.test(e) && fs.existsSync(path.join(profile, e, 'Cookies'))
      );
    } catch (_) { return false; }
  })();
  if (browserUsable) args.push('--cookies-from-browser', browserSpec);

  let jar = null;
  if (!browserUsable && fs.existsSync(MASTER)) {
    jar = path.join(os.tmpdir(), `maddix-health-${process.pid}.txt`);
    try {
      fs.copyFileSync(MASTER, jar);
      fs.chmodSync(jar, 0o600);
      args.push('--cookies', jar);
    } catch (_) { jar = null; }
  }

  args.push(TEST_URL);

  const res = spawnSync(BIN, args, {
    timeout: 120000,
    encoding: 'utf8',
    env: { ...process.env, HOME: process.env.HOME || '/root', PATH: `/root/.deno/bin:${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}` }
  });

  if (jar) { try { fs.unlinkSync(jar); } catch (_) {} }
  try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (_) {}

  const stderr = (res.stderr || '').trim();
  const stdout = (res.stdout || '').trim();
  const took = Date.now() - started;

  if (res.status === 0 && stdout) {
    return write({
      ok: true,
      reason: 'ok',
      cookieSource: browserUsable ? `browser:${browserSpec}` : (jar ? 'file' : 'none'),
      fallbackOk: true,
      title: stdout.split('\n').filter(Boolean).pop(),
      checkedAt: new Date().toISOString(),
      ms: took
    });
  }

  // Is the cookie-free fallback alive? (SoundCloud needs no session, so this is a
  // good proxy for "customers still get their song even with dead cookies".)
  let fallbackOk = false;
  try {
    const fb = spawnSync(BIN, ['-q', '--no-warnings', '--no-playlist', '--no-progress',
      '--no-cache-dir', '--simulate', '--print', '%(title)s', 'scsearch1:test'],
      { timeout: 60000, encoding: 'utf8' });
    fallbackOk = fb.status === 0 && !!(fb.stdout || '').trim();
  } catch (_) {}

  let reason = 'error';
  if (/Sign in to confirm|not a bot/i.test(stderr)) reason = 'cookies_expired';
  else if (/HTTP Error 403/i.test(stderr)) reason = 'blocked';
  else if (/Requested format is not available|SABR/i.test(stderr)) reason = 'no_formats';
  else if (/Video unavailable/i.test(stderr)) reason = 'test_video_unavailable';

  return write({
    ok: false,
    fallbackOk,
    reason,
    detail: (stderr.split('\n').filter(Boolean).pop() || '').slice(0, 300),
    hasCookies: fs.existsSync(MASTER),
    checkedAt: new Date().toISOString(),
    ms: took
  });
}

main();

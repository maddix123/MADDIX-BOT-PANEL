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

/**
 * IMPORTANT: yt-dlp REWRITES the --cookies file when it exits. Pointed at the
 * master file that meant every .song run replaced the admin's cookies with
 * whatever cookies that one run happened to touch — dropping SID/SAPISID and
 * killing the login after a couple of downloads. That is why the cookies seemed
 * to "expire" within hours.
 *
 * So: the master file is now READ-ONLY. Each run gets a private throwaway copy,
 * and the temporary jar is deleted afterwards. Nothing can degrade the master.
 */
function findCookieFile() {
  for (const c of COOKIE_CANDIDATES) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).size > 32) return c;
    } catch (_) {}
  }
  return null;
}

/**
 * LIVE cookies straight out of the browser profile that is signed into YouTube.
 *
 * A pasted cookies.txt dies within hours because Google keeps rotating the
 * __Secure-*PSIDTS cookies and only a real browser session keeps them fresh.
 * The browser on this box is logged in, so yt-dlp reads the profile directly on
 * every run: no pasting, no expiry, nothing to maintain.
 *
 * Override with YTDLP_COOKIES_FROM_BROWSER="chrome:/path/to/profile".
 */
const BROWSER_PROFILE_CANDIDATES = [
  process.env.YTDLP_COOKIES_FROM_BROWSER,
  'chrome:/home/maddix/.config/google-chrome',
  'chromium:/home/maddix/.config/chromium'
].filter(Boolean);

/** ["--cookies-from-browser", "<browser>:<profile>"] when a usable profile exists. */
function browserCookieArgs() {
  for (const raw of BROWSER_PROFILE_CANDIDATES) {
    const spec = String(raw).trim();
    const idx = spec.indexOf(':');
    if (idx < 1) continue;
    const browser = spec.slice(0, idx);
    const profile = spec.slice(idx + 1);
    try {
      // a usable profile has a Default/ (or Profile N/) directory with a Cookies db
      if (!fs.existsSync(profile)) continue;
      const hasDb = fs.readdirSync(profile).some((entry) => {
        const db = path.join(profile, entry, 'Cookies');
        return /^(Default|Profile )/.test(entry) && fs.existsSync(db);
      });
      if (!hasDb) continue;
      return { args: ['--cookies-from-browser', spec], spec, browser };
    } catch (_) {}
  }
  return { args: [], spec: null, browser: null };
}

/** A per-run, throwaway copy of the master cookie jar. */
function makeJarCopy() {
  // live browser cookies win: they never go stale
  const live = browserCookieArgs();
  if (live.spec) return { args: live.args, jar: null, src: `browser:${live.spec}` };

  const src = findCookieFile();
  if (!src) return { args: [], jar: null, src: null };
  try {
    const jar = path.join(
      os.tmpdir(),
      `maddix-jar-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
    );
    fs.copyFileSync(src, jar);
    try { fs.chmodSync(jar, 0o600); } catch (_) {}
    return { args: ['--cookies', jar], jar, src };
  } catch (_) {
    // worst case: read-only use of the master (a failing run writes nothing)
    return { args: ['--cookies', src], jar: null, src };
  }
}

/**
 * Optional HTTP/SOCKS proxy: with a residential/mobile exit IP YouTube stops
 * asking for cookies at all, which is the only truly cookie-free setup.
 * Drop a line like  socks5://user:pass@host:1080  into
 * credentials/download-proxy.txt (or set YTDLP_PROXY) to use it.
 */
function proxyArgs() {
  const candidates = [
    process.env.YTDLP_PROXY,
    path.join(__dirname, '..', 'credentials', 'download-proxy.txt'),
    '/opt/maddix-portal-v2/credentials/download-proxy.txt'
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        const v = fs.readFileSync(c, 'utf8').trim().split('\n')[0].trim();
        if (/^(https?|socks4|socks5h?):\/\//i.test(v)) return ['--proxy', v];
      }
    } catch (_) {}
  }
  return [];
}

function dropJar(jar) {
  if (!jar) return;
  try { fs.unlinkSync(jar); } catch (_) {}
}

/** Kept for error classification: do we have any credentials at all? */
function cookieArgs() {
  const live = browserCookieArgs();
  const file = findCookieFile();
  return { args: [], file, browser: live.spec };
}

/** Does the master still contain the cookies that actually log in? */
function hasLoginCookies(file) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const names = new Set(
      txt.split('\n')
        .filter((l) => l && l[0] !== '#' && l.includes('\t'))
        .map((l) => l.split('\t')[5])
        .filter(Boolean)
    );
    // SID + SAPISID are the pair that actually authenticates a Google session.
    // `__Secure-3PSID` alone looks like a login but is not one.
    return names.has('SID') && names.has('SAPISID');
  } catch (_) {
    return false;
  }
}

function cookiesStatus() {
  // live browser session first — it outlives any pasted file
  const live = browserCookieArgs();
  if (live.spec) {
    return {
      set: true,
      hasLogin: true,
      browser: true,
      browserProfile: live.spec,
      file: null,
      bytes: 0,
      updatedAt: null
    };
  }
  for (const c of COOKIE_CANDIDATES) {
    try {
      if (fs.existsSync(c)) {
        const st = fs.statSync(c);
        return {
          set: st.size > 32,
          hasLogin: hasLoginCookies(c),
          file: c,
          bytes: st.size,
          updatedAt: st.mtime.toISOString()
        };
      }
    } catch (_) {}
  }
  return { set: false, hasLogin: false, browser: false, file: COOKIE_CANDIDATES[0] || null };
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
function run(args, timeoutMs, log = () => {}, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('aborted'));
    const child = spawn(BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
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
        e.needsCookies = !cookieArgs().file && !cookieArgs().browser;
      } else if (/Requested format is not available|no video formats found|SABR/i.test(stderr)) {
        e.reason = 'noFormats';
      } else if (/Private video|Video unavailable|removed by the uploader|age-restricted|members-only/i.test(stderr)) {
        e.reason = 'unavailable';
      } else if (/HTTP Error 403/i.test(stderr)) {
        e.reason = 'forbidden';
        e.botCheck = true;
        e.needsCookies = !cookieArgs().file && !cookieArgs().browser;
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
  return [
    '-q', '--no-warnings', '--no-playlist', '--no-progress',
    '--no-cache-dir', '--no-simulate',
    ...proxyArgs()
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

const HEALTH_FILE = '/opt/maddix-portal-v2/credentials/download-health.json';
let lastHealthWrite = 0;

/**
 * Remember that YouTube just refused us, so later requests skip it immediately
 * and the panel can say so without waiting for the 6-hourly cron.
 */
function noteYouTubeFailure(reason) {
  const now = Date.now();
  if (now - lastHealthWrite < 10 * 60 * 1000) return;   // throttle
  lastHealthWrite = now;
  try {
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8')); } catch (_) {}
    const payload = {
      ...prev,
      ok: false,
      reason: reason || 'cookies_expired',
      fallbackOk: prev.fallbackOk !== false,
      checkedAt: new Date().toISOString(),
      source: 'bot'
    };
    const tmp = HEALTH_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, HEALTH_FILE);
  } catch (_) {}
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
      const jar = makeJarCopy();
      const audioArgs = (extra) => [
        ...baseArgs(),
        ...jar.args,
        '--print', '%(title)s',
        ...extra,
        '-x', '--audio-format', 'mp3', '--audio-quality', '5',
        '-o', path.join(dir, 'audio.%(ext)s'),
        url
      ];
      let stdout;
      try {
        // Ask for an audio-only stream up front. Without -f, yt-dlp picks the
        // default video+audio format, which YouTube often refuses with
        // "Requested format is not available" — that cost us a full wasted
        // attempt (and seconds of latency) on every music-video track.
        const FORMATS = ['bestaudio/best', 'bestaudio*/best', 'best'];
        let lastErr;
        for (let i = 0; i < FORMATS.length && stdout === undefined; i++) {
          try {
            ({ stdout } = await run(audioArgs(['-f', FORMATS[i]]), timeoutMs, log));
          } catch (err) {
            lastErr = err;
            if (!/format is not available/i.test(err.message)) throw err;
            log(`[yt-dlp] format "${FORMATS[i]}" unavailable, trying next`);
          }
        }
        if (stdout === undefined) throw lastErr || new Error('no usable audio format');
      } finally {
        mergeJar(jar.src, jar.jar);
        dropJar(jar.jar);
      }

      const title = stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
      const { buffer, ext, size } = readAndClean(dir);
      log(`[yt-dlp] audio ok: ${size} bytes ${ext} — ${title}`);
      return { buffer, ext, size, title, source: 'yt-dlp' };
    } catch (err) {
      if (err && (err.reason === 'botCheck' || err.reason === 'forbidden')) {
        noteYouTubeFailure(err.reason === 'forbidden' ? 'blocked' : 'cookies_expired');
      }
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
      const jar = makeJarCopy();
      const videoArgs = (extra) => [
        ...baseArgs(),
        ...jar.args,
        '--print', '%(title)s',
        ...extra,
        '--merge-output-format', 'mp4',
        '-o', path.join(dir, 'video.%(ext)s'),
        url
      ];
      let stdout;
      try {
        try {
          ({ stdout } = await run(videoArgs([
            '-f', `bv*[height<=${maxHeight}][ext=mp4]+ba[ext=m4a]/bv*[height<=${maxHeight}]+ba/b[ext=mp4]/b`
          ]), timeoutMs, log));
        } catch (err) {
          if (!/format is not available/i.test(err.message)) throw err;
          log('[yt-dlp] retrying video with default format selection');
          ({ stdout } = await run(videoArgs([]), timeoutMs, log));
        }
      } finally {
        mergeJar(jar.src, jar.jar);
        dropJar(jar.jar);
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

// ======================================================================
// Cookie jar maintenance
// ======================================================================

function parseJar(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    if (!line || line[0] === '#' || !line.includes('\t')) continue;
    const f = line.split('\t');
    if (f.length < 7) continue;
    map.set(`${f[0]}|${f[2]}|${f[5]}`, { expiry: f[4], value: f[6] });
  }
  return map;
}

/**
 * Google rotates the `__Secure-*PSIDTS` cookies constantly. If we throw those
 * rotations away the session eventually rots; if we naively overwrite the file
 * (what yt-dlp does) we lose the login cookies entirely — that was the bug.
 *
 * So: UPDATE ONLY. Cookies that already exist in the master get their value /
 * expiry refreshed from the run's jar. Nothing is ever added or removed, so the
 * master can only get fresher, never smaller.
 */
function mergeJar(masterPath, jarPath) {
  try {
    if (!masterPath || !jarPath) return 0;
    if (!fs.existsSync(masterPath) || !fs.existsSync(jarPath)) return 0;
    const jarMap = parseJar(fs.readFileSync(jarPath, 'utf8'));
    if (!jarMap.size) return 0;
    const masterTxt = fs.readFileSync(masterPath, 'utf8');
    let updated = 0;
    const out = masterTxt.split('\n').map((line) => {
      if (!line || line[0] === '#' || !line.includes('\t')) return line;
      const f = line.split('\t');
      if (f.length < 7) return line;
      const fresh = jarMap.get(`${f[0]}|${f[2]}|${f[5]}`);
      if (fresh && fresh.value && fresh.value !== f[6]) {
        updated++;
        f[6] = fresh.value;
        if (fresh.expiry) f[4] = fresh.expiry;
        return f.join('\t');
      }
      return line;
    });
    if (updated) {
      const tmp = masterPath + '.tmp';
      fs.writeFileSync(tmp, out.join('\n'), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, masterPath);   // atomic: a reader never sees half a file
    }
    return updated;
  } catch (_) {
    return 0;
  }
}

// ======================================================================
// Cookie-free fallbacks — these have NO session to expire
// ======================================================================

/** Download audio from a yt-dlp "search:" target (SoundCloud etc). */
async function searchAudio(target, sourceName, opts = {}) {
  const { log = () => {}, timeoutMs = 180000, extra = [], signal = null } = opts;
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maddix-fb-'));
    try {
      const { stdout } = await run([
        ...baseArgs(),
        '--print', '%(title)s',
        ...extra,
        '-x', '--audio-format', 'mp3', '--audio-quality', '5',
        '-o', path.join(dir, 'audio.%(ext)s'),
        target
      ], timeoutMs, log, signal);
      const title = stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
      const out = readAndClean(dir);
      log(`[fallback] ${sourceName} ok: ${out.size} bytes — ${title}`);
      return { buffer: out.buffer, ext: out.ext, size: out.size, title, source: sourceName };
    } catch (err) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
      throw err;
    }
  }
}

/** Audius: free public API, no account, no cookies, full-length tracks. */
async function audiusAudio(query, opts = {}) {
  const { log = () => {}, signal: outer = null } = opts;
  const APP = 'MADDIXBOT';
  const ctl = (ms) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    if (t.unref) t.unref();
    if (outer && outer.aborted) c.abort();
    if (outer) outer.addEventListener('abort', () => c.abort(), { once: true });
    return c.signal;
  };

  let hosts = [];
  try {
    const hostsRes = await fetch('https://api.audius.co', { signal: ctl(15000) });
    hosts = (await hostsRes.json()).data || [];
  } catch (_) {}
  if (!Array.isArray(hosts) || !hosts.length) {
    hosts = ['https://discoveryprovider.audius.co', 'https://api.audius.co'];
  }
  let lastErr;
  for (const host of hosts.slice(0, 5)) {
    try {
      const sres = await fetch(
        `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=${APP}`,
        { signal: ctl(20000) }
      );
      const tracks = (await sres.json()).data || [];
      const usable = tracks
        .filter((t) => t && t.is_streamable && !t.is_delete)
        .sort((a, b) => (JUNK_TITLE.test(a.title) ? 1 : 0) - (JUNK_TITLE.test(b.title) ? 1 : 0) ||
                        (b.duration || 0) - (a.duration || 0))
        .slice(0, 4);
      if (!usable.length) continue;
      // prefer a full-length result over a 30-second snippet
      usable.sort((a, b) => (b.duration || 0) - (a.duration || 0));
      const track = usable[0];
      const r = await fetch(`${host}/v1/tracks/${track.id}/stream?app_name=${APP}`, { signal: ctl(120000) });
      if (!r.ok) throw new Error(`stream HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf || buf.length < 20000) throw new Error('stream too small');
      log(`[fallback] audius ok: ${buf.length} bytes — ${track.title}`);
      return {
        buffer: buf,
        ext: 'mp3',
        size: buf.length,
        title: `${track.title} — ${track.user?.name || 'Audius'}`,
        source: 'Audius'
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('audius returned nothing');
}

/**
 * How well does a result title match what was asked for? Used to avoid handing
 * someone a 30-second cover when the real track was available.
 */
function scoreMatch(title, query) {
  const words = (t) => String(t || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);
  const q = words(query);
  if (!q.length) return 0;
  const t = new Set(words(title));
  let hit = 0;
  for (const w of q) if (t.has(w)) hit++;
  let score = hit / q.length;
  // A cover/remix/slowed version matches every word of the query too — which is
  // exactly why it used to win. Push those down hard.
  if (JUNK_TITLE.test(title || '')) score *= 0.3;
  return score;
}

const JUNK_TITLE = /cover|remix|slowed|sped ?up|instrumental|karaoke|mashup|fingerstyle|nightcore|8d|lofi|lo-fi|bass ?boost|reverb|edit|flip|bootleg|tribute/i;

/**
 * Try to get a song from sources that never need cookies.
 * Used when YouTube refuses (dead cookies, IP block).
 *
 * Both sources start at once (Audius ~4 s, SoundCloud ~11 s). The first result
 * that clearly matches the request wins immediately; if the early one is only a
 * loose match (a cover/remix), we give the slower source a few more seconds to
 * produce something better.
 */
async function fallbackAudio(query, opts = {}) {
  const { log = () => {} } = opts;
  const q = String(query || '').trim();
  if (!q) throw new Error('no query for fallback');

  return withSlot(async () => {
    const started = Date.now();
    const GOOD = 0.6;
    const GRACE_MS = 4000;      // how long to wait for a better (non-junk) match
    const ctrls = [new AbortController(), new AbortController()];
    const attempts = [
      audiusAudio(q, { log, signal: ctrls[0].signal }).then((r) => ({ ...r, score: scoreMatch(r.title, q) })),
      searchAudio(`scsearch5:${q}`, 'SoundCloud', { log, signal: ctrls[1].signal }).then((r) => ({ ...r, score: scoreMatch(r.title, q) }))
    ];

    return new Promise((resolve, reject) => {
      let done = 0;
      let best = null;
      let lastErr = null;
      let timer = null;
      const finish = () => {
        if (timer) clearTimeout(timer);
        // stop the loser: no point downloading a second copy we will not use
        for (const c of ctrls) { try { c.abort(); } catch (_) {} }
        if (best) {
          log(`[fallback] served by ${best.source} in ${Date.now() - started}ms (match ${best.score.toFixed(2)})`);
          return resolve(best);
        }
        reject(lastErr || new Error('all cookie-free fallbacks failed'));
      };

      for (const p of attempts) {
        p.then((res) => {
          done++;
          if (res && res.buffer && res.buffer.length > 20000) {
            if (!best || res.score > best.score) best = res;
            if (best.score >= GOOD) return finish();
          }
          if (done === attempts.length) return finish();
          if (!timer) timer = setTimeout(finish, GRACE_MS);   // give the others a chance
        }).catch((err) => {
          done++;
          lastErr = err;
          log(`[fallback] source failed: ${err.message}`);
          if (done === attempts.length) finish();
        });
      }
    });
  });
}

/**
 * Is YouTube worth attempting right now?
 *
 * The datacenter IP gets bot-checked intermittently, so this follows the latest
 * evidence rather than a fixed rule: if the health probe succeeded recently we
 * try YouTube (best quality); if it failed recently we skip straight to the
 * cookie-free sources (fast path). With no evidence we fall back to whether the
 * cookie file still has its login cookies.
 */
function youtubeUsable() {
  try {
    const health = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8'));
    const age = health.checkedAt ? Date.now() - Date.parse(health.checkedAt) : Infinity;
    if (age < 12 * 3600 * 1000) return health.ok === true;
  } catch (_) {}
  const st = cookiesStatus();
  return !!(st.set && st.hasLogin);
}

module.exports = {
  downloadAudio, downloadVideo, available, cookiesStatus,
  findCookieFile, makeJarCopy, mergeJar, fallbackAudio, searchAudio, audiusAudio,
  youtubeUsable, noteYouTubeFailure, BIN
};

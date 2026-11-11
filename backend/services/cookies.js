/**
 * Cookie input helpers.
 *
 * People (and browser extensions) hand us cookies in two different shapes:
 *
 *   1. Netscape "cookies.txt"  (tabs, as exported by “Get cookies.txt LOCALLY”)
 *   2. A raw Cookie header     (SID=...; SAPISID=...; __Secure-3PSID=...)
 *
 * yt-dlp only understands shape 1, so shape 2 is converted here. This is why the
 * panel used to reject a perfectly good paste.
 */
import fs from 'fs';

const ONE_YEAR = 400 * 24 * 3600;

/** Does this look like "name=value; name=value" rather than a Netscape file? */
export function isCookieHeader(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (t.includes('\t')) return false;              // Netscape rows are tab separated
  return /(^|;\s*)[\w.\-]+=/.test(t);
}

/** Convert a Cookie header into Netscape rows on the youtube.com domain. */
export function cookieHeaderToNetscape(header, domain = '.youtube.com') {
  const expiry = Math.floor(Date.now() / 1000) + ONE_YEAR;
  const out = [
    '# Netscape HTTP Cookie File',
    '# converted from a Cookie header by the Maddix panel — do not edit'
  ];
  const seen = new Set();
  for (const part of String(header || '').split(';')) {
    const piece = part.trim();
    if (!piece) continue;
    const eq = piece.indexOf('=');
    if (eq < 1) continue;
    const name = piece.slice(0, eq).trim();
    const value = piece.slice(eq + 1).trim().replace(/&amp;/g, '&');
    if (!/^[\w.\-]+$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(`${domain}\tTRUE\t/\tTRUE\t${expiry}\t${name}\t${value}`);
  }
  return `${out.join('\n')}\n`;
}

/** Always store Netscape format, whatever the admin pasted. */
export function normaliseCookies(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  return isCookieHeader(raw) ? cookieHeaderToNetscape(raw) : (raw.endsWith('\n') ? raw : `${raw}\n`);
}

/** Which cookie names are present (used to tell "logged in" from "looks logged in"). */
export function cookieNames(netscapeText) {
  const names = new Set();
  for (const line of String(netscapeText || '').split('\n')) {
    if (!line || line[0] === '#' || !line.includes('\t')) continue;
    const f = line.split('\t');
    if (f[5]) names.add(f[5]);
  }
  return names;
}

/** SID + SAPISID are the pair that authenticates; __Secure-3PSID alone is not a login. */
export function hasLoginCookies(fileOrText) {
  let txt = String(fileOrText || '');
  if (!txt.includes('\t')) {
    try { txt = fs.readFileSync(txt, 'utf8'); } catch (_) { return false; }
  }
  const names = cookieNames(txt);
  return names.has('SID') && names.has('SAPISID');
}

export function countCookies(netscapeText) {
  return cookieNames(netscapeText).size;
}

// ---------------------------------------------------------------------------
// LivePay (livepay.me) API client — mobile money collections for Uganda.
//
// Verified against the live gateway on 2026-11-12:
//   GET  /check-balance?accountNumber=&currency=          -> { success, balance, ... }
//   GET  /transaction-status?accountNumber=&currency=&reference=
//   GET  /transaction-history?accountNumber=&currency=&limit=
//   POST /collect-money  { accountNumber, phoneNumber, amount, currency,
//                          reference, description, network? }
//        - reference: no spaces, <= 30 chars
//        - amount: minimum 500 UGX
//
// Auth:      Authorization: Bearer <LIVEPAY_API_KEY>
// IP gate:   the gateway only answers from whitelisted IPs (dashboard ->
//            Developer Portal -> IP Whitelist). Both the IPv4 and IPv6 egress
//            of this box are whitelisted.
// Webhooks:  header `x-webhook-signature: t=<ts>,v=<hmac>` where
//            hmac = HMAC_SHA256(secret, webhookUrl + ts + "customer_reference" +
//                   cr + "internal_reference" + ir + "status" + status)
//            (keys sorted alphabetically, no separators).
// ---------------------------------------------------------------------------
import crypto from 'crypto';

const baseUrl = () => (process.env.LIVEPAY_BASE_URL || 'https://livepay.me/api').replace(/\/+$/, '');
const apiKey = () => (process.env.LIVEPAY_API_KEY || '').trim();
const accountNumber = () => (process.env.LIVEPAY_ACCOUNT_NUMBER || '').trim();

export const currency = () => (process.env.LIVEPAY_CURRENCY || 'UGX').trim().toUpperCase();
export const minAmount = () => Number(process.env.LIVEPAY_MIN_AMOUNT || 500);
export const isConfigured = () => Boolean(apiKey() && accountNumber());
export const account = () => accountNumber();

export class LivePayError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'LivePayError';
    this.status = status;
    this.body = body;
  }
}

async function request(path, { method = 'GET', query, body, timeout = 25000 } = {}) {
  if (!isConfigured()) {
    throw new LivePayError('LivePay is not configured (LIVEPAY_API_KEY / LIVEPAY_ACCOUNT_NUMBER missing)', 500);
  }

  let url = `${baseUrl()}${path}`;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') qs.append(k, String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey()}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timer);
    throw new LivePayError(
      err.name === 'AbortError' ? `LivePay timed out after ${timeout}ms` : `LivePay network error: ${err.message}`,
      0
    );
  }
  clearTimeout(timer);

  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }

  if (!res.ok) {
    const msg = data.error || data.message || `LivePay HTTP ${res.status}`;
    throw new LivePayError(msg, res.status, data);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Uganda mobile money helpers
// ---------------------------------------------------------------------------
// MTN Uganda prefixes: 77, 78, 76, 39, 31   |   Airtel: 70, 75, 74, 20, 72
const MTN = ['77', '78', '76', '39', '31'];
const AIRTEL = ['70', '75', '74', '20', '72'];

export function normalizeMsisdn(phone) {
  let digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('256')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return digits ? `+256${digits}` : '';
}

export function detectNetwork(phone) {
  const local = normalizeMsisdn(phone).replace(/^\+256/, '');
  const prefix = local.slice(0, 2);
  if (MTN.includes(prefix)) return 'MTN';
  if (AIRTEL.includes(prefix)) return 'AIRTEL';
  return 'MTN'; // gateway accepts MTN/AIRTEL; default keeps the flow alive
}

export function isValidUgandaNumber(phone) {
  return /^\+256[0-9]{9}$/.test(normalizeMsisdn(phone));
}

// references: no spaces, <= 30 chars, unique per payment
export function newReference(prefix = 'MB') {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}${stamp}${rand}`.slice(0, 30);
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------
export async function collectMoney({ phoneNumber, amount, reference, description, network, idempotencyKey }) {
  if (!description || !String(description).trim()) throw new LivePayError('description is required', 400);
  if (String(reference).includes(' ')) throw new LivePayError('reference must not contain spaces', 400);
  if (String(reference).length > 30) throw new LivePayError('reference must be at most 30 characters', 400);
  if (!Number.isFinite(Number(amount)) || Number(amount) < minAmount()) {
    throw new LivePayError(`amount must be at least ${minAmount()} ${currency()}`, 400);
  }

  const msisdn = normalizeMsisdn(phoneNumber);
  if (!isValidUgandaNumber(msisdn)) throw new LivePayError('a valid Uganda number (+256...) is required', 400);

  return request('/collect-money', {
    method: 'POST',
    body: {
      accountNumber: accountNumber(),
      phoneNumber: msisdn,
      amount: Number(amount),
      currency: currency(),
      reference,
      description: String(description).slice(0, 120),
      network: network || detectNetwork(msisdn)
    },
    timeout: 40000
  });
}

export async function transactionStatus(reference) {
  return request('/transaction-status', {
    query: { accountNumber: accountNumber(), currency: currency(), reference }
  });
}

export async function checkBalance() {
  return request('/check-balance', { query: { accountNumber: accountNumber(), currency: currency() } });
}

export async function transactionHistory({ limit = 20 } = {}) {
  return request('/transaction-history', {
    query: { accountNumber: accountNumber(), currency: currency(), limit }
  });
}

// Normalise whatever the gateway calls it into our three states.
export function normalizeStatus(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (['success', 'successful', 'completed', 'complete', 'paid'].includes(s)) return 'success';
  if (['failed', 'failure', 'cancelled', 'canceled', 'rejected', 'declined', 'expired', 'reversed'].includes(s)) {
    return 'failed';
  }
  return 'pending';
}

export function pickStatus(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return (
    payload.status ||
    payload.transaction?.status ||
    payload.data?.status ||
    payload.transaction_status ||
    null
  );
}

// ---------------------------------------------------------------------------
// Webhook signature verification (mirrors livepay-node's algorithm)
// ---------------------------------------------------------------------------
export function verifyWebhook({ payload, signatureHeader, webhookUrl, tolerance = 600 }) {
  const secret = (process.env.LIVEPAY_WEBHOOK_SECRET || '').trim();
  if (!secret) return { ok: false, reason: 'LIVEPAY_WEBHOOK_SECRET is not set' };
  if (!signatureHeader) return { ok: false, reason: 'missing signature header' };

  const parts = String(signatureHeader).split(',').map((p) => p.trim());
  let ts = '';
  let sig = '';
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') ts = v;
    else if (k === 'v') sig = v;
  }
  if (!ts || !sig) return { ok: false, reason: 'malformed signature header' };

  const tsNum = parseInt(ts, 10);
  if (Number.isNaN(tsNum)) return { ok: false, reason: 'bad timestamp' };
  const tsSeconds = tsNum > 1e11 ? Math.floor(tsNum / 1000) : tsNum;
  if (tolerance > 0 && Math.abs(Math.floor(Date.now() / 1000) - tsSeconds) > tolerance) {
    return { ok: false, reason: 'timestamp outside tolerance' };
  }

  const p = typeof payload === 'string' ? JSON.parse(payload) : payload || {};
  const fields = {};
  for (const key of ['customer_reference', 'internal_reference', 'status']) {
    if (p[key] !== undefined && p[key] !== null) fields[key] = String(p[key]);
  }
  let stringToSign = `${webhookUrl}${ts}`;
  for (const key of Object.keys(fields).sort()) stringToSign += key + fields[key];

  const expected = crypto.createHmac('sha256', secret).update(stringToSign).digest('hex');
  const a = Buffer.from(expected.toLowerCase());
  const b = Buffer.from(String(sig).toLowerCase());
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { ok, reason: ok ? null : 'signature mismatch' };
}

export function publicWebhookUrl(req) {
  if (process.env.LIVEPAY_WEBHOOK_URL) return process.env.LIVEPAY_WEBHOOK_URL;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}${req.originalUrl.split('?')[0]}`;
}

export default {
  collectMoney,
  transactionStatus,
  checkBalance,
  transactionHistory,
  verifyWebhook,
  normalizeStatus,
  pickStatus,
  detectNetwork,
  normalizeMsisdn,
  isValidUgandaNumber,
  newReference,
  publicWebhookUrl,
  isConfigured,
  currency,
  minAmount,
  account,
  LivePayError
};

// ---------------------------------------------------------------------------
// Keeps a Payment row in sync with LivePay.
//
// Webhooks are the fast path (seconds), this is the safety net: if the webhook
// cannot be delivered — the panel is behind Cloudflare, the domain is not
// resolving yet, LivePay retries and gives up — the poller still confirms the
// payment and starts the bot. Both paths end up in the same idempotent
// fulfilHire().
// ---------------------------------------------------------------------------
import { transactionStatus, normalizeStatus, pickStatus, LivePayError } from './livepay.js';
import { fulfilHire } from './hire.js';

const REFRESH_WINDOW_MS = 7000;
export const PAYMENT_TTL_MINUTES = Number(process.env.LIVEPAY_TTL_MINUTES || 30);

export function isExpired(payment) {
  return (
    payment.status === 'pending' &&
    payment.createdAt &&
    Date.now() - new Date(payment.createdAt).getTime() > PAYMENT_TTL_MINUTES * 60 * 1000
  );
}

export async function syncPayment(payment, { force = false } = {}) {
  if (!payment || payment.status !== 'pending') return payment;

  if (isExpired(payment)) {
    payment.status = 'expired';
    payment.message = payment.message || 'No mobile money confirmation arrived in time.';
    await payment.save();
    return payment;
  }

  if (!force && payment.lastCheckedAt && Date.now() - new Date(payment.lastCheckedAt).getTime() < REFRESH_WINDOW_MS) {
    return payment;
  }

  payment.lastCheckedAt = new Date();
  try {
    const data = await transactionStatus(payment.reference);
    const state = normalizeStatus(pickStatus(data));

    payment.provider = data.provider || data.transaction?.provider || payment.provider;
    payment.providerTransactionId =
      data.provider_transaction_id || data.transaction?.provider_transaction_id || payment.providerTransactionId;
    if (data.charge) payment.charge = Number(data.charge) || payment.charge;
    if (data.message || data.transaction?.message) payment.message = data.message || data.transaction.message;

    if (state === 'success') {
      payment.status = 'success';
      payment.paidAt = payment.paidAt || new Date();
    } else if (state === 'failed') {
      payment.status = 'failed';
    }
  } catch (err) {
    // 404 simply means "the customer has not approved the prompt yet"
    if (!(err instanceof LivePayError && err.status === 404)) {
      console.warn(`[LIVEPAY] status check failed for ${payment.reference}: ${err.message}`);
      payment.message = err.message;
    }
  }

  await payment.save();

  if (payment.status === 'success') {
    await fulfilHire(payment);
  }
  return payment;
}

export default { syncPayment, isExpired, PAYMENT_TTL_MINUTES };

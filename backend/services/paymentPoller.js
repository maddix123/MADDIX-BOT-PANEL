// ---------------------------------------------------------------------------
// Background confirmation loop for pending mobile-money payments.
// Runs every 20s; each payment is re-checked at most every ~7s.
// ---------------------------------------------------------------------------
import Payment from '../models/Payment.js';
import { syncPayment, PAYMENT_TTL_MINUTES } from './paymentSync.js';

let timer = null;
let running = false;

export function startPaymentPoller({ intervalMs = 20000 } = {}) {
  if (timer) return timer;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const since = new Date(Date.now() - PAYMENT_TTL_MINUTES * 60 * 1000);
      const pending = await Payment.find({ status: 'pending', createdAt: { $gte: since } }).limit(25);
      for (const payment of pending) {
        await syncPayment(payment).catch((err) =>
          console.warn(`[PAYPOLL] ${payment.reference}: ${err.message}`)
        );
      }
    } catch (err) {
      console.warn('[PAYPOLL] loop error:', err.message);
    } finally {
      running = false;
    }
  };

  timer = setInterval(tick, intervalMs);
  setTimeout(tick, 8000);
  console.log(`[PAYPOLL] LivePay confirmation poller started (every ${Math.round(intervalMs / 1000)}s)`);
  return timer;
}

export function stopPaymentPoller() {
  if (timer) clearInterval(timer);
  timer = null;
}

export default { startPaymentPoller, stopPaymentPoller };

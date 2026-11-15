import mongoose from 'mongoose';

// ---------------------------------------------------------------------------
// One row per hire that is paid for with mobile money.
//
// A Payment is created *before* the customer is charged (status "pending"), the
// MoMo prompt goes out, and the row is flipped to "success" either by the
// LivePay webhook or by the status poller. The bot is deployed exactly once,
// guarded by `botInstance` — a duplicated webhook can never hire twice.
// ---------------------------------------------------------------------------
const paymentSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true }, // our customer_reference, sent to LivePay
    internalReference: { type: String, default: null }, // LivePay's internal_reference

    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    purpose: { type: String, enum: ['hire', 'renewal'], default: 'hire' },

    // what is being bought
    botType: { type: String, enum: ['bot-one', 'bot-two'], required: true },
    instanceName: { type: String, required: true },
    phoneNumber: { type: String, required: true }, // WhatsApp number that will be linked
    payerMsisdn: { type: String, required: true }, // mobile money number that is charged
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Package', default: null },
    planName: { type: String, required: true },
    durationDays: { type: Number, required: true }, // days bought
    // How many of those days go to the FIRST bot; the rest stays in the day bank
    // so the customer can deploy more bots with it (or deploy again after
    // deleting one). Empty = all of them.
    deployDays: { type: Number, default: null },
    credited: { type: Boolean, default: false },

    // money
    amount: { type: Number, required: true }, // in minor-free UGX units
    currency: { type: String, default: 'UGX' },
    charge: { type: Number, default: 0 }, // gateway fee, when reported
    network: { type: String, enum: ['MTN', 'AIRTEL'], default: 'MTN' },

    // state
    status: {
      type: String,
      enum: ['pending', 'success', 'failed', 'cancelled', 'expired'],
      default: 'pending',
      index: true
    },
    provider: { type: String, default: null }, // MTN / AIRTEL as reported by LivePay
    providerTransactionId: { type: String, default: null },
    message: { type: String, default: null },

    botInstance: { type: mongoose.Schema.Types.ObjectId, ref: 'BotInstance', default: null },

    paidAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    webhookPayload: { type: mongoose.Schema.Types.Mixed, default: null }
  },
  { timestamps: true }
);

paymentSchema.index({ status: 1, createdAt: 1 });

paymentSchema.methods.markSuccess = async function (source) {
  if (this.status === 'success') return this;
  this.status = 'success';
  this.paidAt = this.paidAt || new Date();
  if (source) this.message = source;
  await this.save();
  return this;
};

paymentSchema.methods.markFailed = async function (reason) {
  if (this.status === 'success') return this;
  this.status = 'failed';
  if (reason) this.message = reason;
  await this.save();
  return this;
};

export default mongoose.model('Payment', paymentSchema);

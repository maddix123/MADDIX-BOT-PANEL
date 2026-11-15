import mongoose from 'mongoose';

// ---------------------------------------------------------------------------
// Ledger for the "day bank".
//
// A customer pays for TIME, not for a specific bot. Paying for 30 days puts 30
// days in the bank; deploying a bot spends some of them; deleting a bot puts the
// time it had left back. This collection is the audit trail of every movement so
// a customer (or the admin) can always see where the days went.
// ---------------------------------------------------------------------------
const creditSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // positive = added (purchase / refund), negative = spent (deploy)
    days: { type: Number, required: true },
    reason: {
      type: String,
      enum: ['purchase', 'deploy', 'refund', 'admin-grant', 'admin-deduct', 'expire'],
      required: true
    },
    balanceAfter: { type: Number, default: 0 },
    botInstance: { type: mongoose.Schema.Types.ObjectId, ref: 'BotInstance', default: null },
    payment: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', default: null },
    note: { type: String, default: '' }
  },
  { timestamps: true }
);

creditSchema.index({ user: 1, createdAt: -1 });

export default mongoose.model('Credit', creditSchema);

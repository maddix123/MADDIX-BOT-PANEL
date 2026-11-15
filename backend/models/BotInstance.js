import mongoose from 'mongoose';

const botInstanceSchema = new mongoose.Schema({
  instanceId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  botType: { type: String, enum: ['bot-one', 'bot-two'], required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  phoneNumber: { type: String, default: '' },
  status: { type: String, enum: ['pending', 'connecting', 'waiting_for_pairing', 'connected', 'disconnected', 'error', 'restarting'], default: 'pending' },
  pairingCode: { type: String, default: null },
  cost: { type: Number, default: 5 },
  // Free bots (admin awards / admin's own bots): no payment was ever taken.
  comped: { type: Boolean, default: false },
  awardedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  awardNote: { type: String, default: '' },
  lifetime: { type: Boolean, default: false },
  // Where this bot's time came from: 'payment' (first bot of a MoMo payment),
  // 'balance' (deployed later out of the day bank), 'admin' (gift / comp).
  // Deleting a bot refunds what is left only for the first two.
  paidFrom: { type: String, enum: ['payment', 'balance', 'admin', null], default: null },
  processId: { type: Number },
  logs: [{ level: String, message: String, timestamp: { type: Date, default: Date.now } }],
  maxRestarts: { type: Number, default: 5 },
  durationDays: { type: Number, default: 30 },
  expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) }
}, { timestamps: true });

// ---------------------------------------------------------------------------
// IMPORTANT: these used to call this.save() on every bot stdout chunk. A bot
// prints many chunks per second, so several save() calls for the SAME document
// raced each other and mongoose threw:
//     ParallelSaveError: Can't save() the same doc multiple times in parallel
// which silently dropped log lines and status updates (and spammed the panel log).
//
// Writes now go through atomic updateOne() calls instead: no document-level
// contention, and the in-memory object is kept in sync for callers that read it.
// ---------------------------------------------------------------------------
botInstanceSchema.methods.addLog = async function(level, message) {
  const entry = { level, message, timestamp: new Date() };
  this.logs.push(entry);
  if (this.logs.length > 100) this.logs = this.logs.slice(-100);
  await this.constructor.updateOne(
    { _id: this._id },
    { $push: { logs: { $each: [entry], $slice: -100 } } }
  ).catch(() => {});
};

botInstanceSchema.methods.markConnected = async function(phone) {
  this.status = 'connected';
  if (phone) this.phoneNumber = phone;
  await this.constructor.updateOne(
    { _id: this._id },
    // clear the stale pairing code once we're actually connected — it was
    // still being shown in the UI next to a connected bot
    { $set: { status: 'connected', pairingCode: null, ...(phone ? { phoneNumber: phone } : {}) } }
  ).catch(() => {});
};

botInstanceSchema.methods.markDisconnected = async function() {
  this.status = 'disconnected';
  await this.constructor.updateOne({ _id: this._id }, { $set: { status: 'disconnected' } }).catch(() => {});
};

export default mongoose.model('BotInstance', botInstanceSchema);

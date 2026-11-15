import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true },
  email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  password: { type: String, required: true },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  referralCode: { type: String, unique: true },
  referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  isActive: { type: Boolean, default: true },
  // Days of paid bot time the account can still deploy (paid once, split over
  // any number of bots, and never lost when a bot is deleted). See services/daybank.js
  dayBalance: { type: Number, default: 0 },
  botInstances: [{ type: mongoose.Schema.Types.ObjectId, ref: 'BotInstance' }]
}, { timestamps: true });

userSchema.pre('save', async function(next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 12);
  next();
});

userSchema.methods.comparePassword = async function(candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

// The coin balance is gone: hiring a bot is paid for with mobile money
// (see models/Payment.js and routes/payments.js).

export default mongoose.model('User', userSchema);

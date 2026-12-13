const mongoose = require('mongoose');

const categorySchema = new mongoose.Schema(
  {
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true },
    name: { type: String, required: true, trim: true },
    baseFee: { type: Number, required: true, default: 0 },
    fee: { type: Number },
    price: { type: Number },
    entryFee: { type: Number },
    lateFee: { type: Number, default: 0 },
    baseFeeUSD: { type: Number, default: 20 },
    lateFeeUSD: { type: Number, default: 5 },
    lateFeeStartDate: { type: Date },
    subcategories: { type: [String], default: [] }, // e.g. ['Under 54 kg', 'Under 58 kg']
    status: { type: String, enum: ['active', 'upcoming', 'inactive'], default: 'active' },
  },
  { timestamps: true }
);

categorySchema.pre('save', function (next) {
  const resolvedFee = this.baseFee !== undefined ? this.baseFee : this.fee;
  if (resolvedFee !== undefined) {
    this.baseFee = resolvedFee;
    if (this.fee === undefined) this.fee = resolvedFee;
    if (this.price === undefined) this.price = resolvedFee;
    if (this.entryFee === undefined) this.entryFee = resolvedFee;
  }
  if (typeof next === 'function') {
    return next();
  }
});

module.exports = mongoose.model('Category', categorySchema);

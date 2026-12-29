const mongoose = require('mongoose');
const { cleanStr } = require('../utils/categoryMatcher');
const { RANKED_POSITIONS } = require('../utils/resultPositions');

const rowSchema = new mongoose.Schema(
  {
    position: { type: String, enum: RANKED_POSITIONS, required: true },
    name: { type: String, required: true, trim: true },
    team: { type: String, default: '', trim: true },
    city: { type: String, default: '', trim: true },
    countryCode: { type: String, default: 'pk', lowercase: true, match: /^[a-z]{2}$/ },
    athleteId: { type: String, default: '' },
    score: { type: Number, default: null }, // for admins only: never sent to the public website
  },
  { _id: false }
);

/**
 * The finalised announcement card of one event + category + sub-category + pool. It is a snapshot
 * edited by an admin: it never changes Result or Registration records, and vice versa.
 */
const resultCardSchema = new mongoose.Schema(
  {
    // One card per division and pool; built by the controller, so saving again updates the card.
    cardKey: { type: String, required: true, unique: true },
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true, index: true },
    categoryId: { type: String, default: '' },
    categoryName: { type: String, required: true, trim: true },
    subCategory: { type: String, default: '', trim: true },
    pool: { type: Number, default: null },
    declaredBy: { type: String, default: '', trim: true },
    rows: { type: [rowSchema], default: [] },
    published: { type: Boolean, default: false },
    // Readable copy of `published`, always written together with it. The website checks `published`.
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
  },
  { timestamps: true }
);

/** The key that makes a card unique: event + category + sub-category + pool. */
resultCardSchema.statics.buildCardKey = ({ eventId, categoryId, categoryName, subCategory, pool }) =>
  [String(eventId).toLowerCase(), categoryId || cleanStr(categoryName), cleanStr(subCategory), pool || 0].join('|');

module.exports = mongoose.models.ResultCard || mongoose.model('ResultCard', resultCardSchema);

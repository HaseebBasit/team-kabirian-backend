const mongoose = require('mongoose');

/**
 * One result per (athlete + category + sub-category) slot.
 * `position` is one of Gold, Silver, 1st Bronze, 2nd Bronze, Participation ('' = scored, medal pending);
 * records saved before 2026-12 may still hold legacy labels such as "3rd (Bronze 🥉)".
 * `score` is a Number for new records; legacy records may hold strings such as "9.85".
 */
const resultSchema = new mongoose.Schema(
  {
    eventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Event',
      required: true,
    },
    // Slot identity (absent on legacy records, which were keyed by event + player + category)
    registrationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Registration', default: null },
    athleteId: { type: String, default: '' },
    athleteIndex: { type: Number, default: null },
    categoryIndex: { type: Number, default: null },
    categoryId: {
      type: String,
      default: '',
    },
    categoryName: {
      type: String,
      default: 'General',
    },
    subCategory: {
      type: String,
      default: 'Open',
    },
    teamName: {
      type: String,
      default: '',
    },
    playerName: {
      type: String,
      required: true,
      trim: true,
    },
    position: {
      type: String,
      default: '',
    },
    score: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    pool: { type: Number, default: null },
    resultNotes: { type: String, default: '' },
    isPublished: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    strict: false,
  }
);

resultSchema.index({ eventId: 1, categoryName: 1 });
resultSchema.index({ registrationId: 1 });

module.exports = mongoose.models.Result || mongoose.model('Result', resultSchema);

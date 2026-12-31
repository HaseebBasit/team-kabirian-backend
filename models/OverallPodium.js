const mongoose = require('mongoose');

/** How the overall team standings of one event are ranked and announced. Nothing is public until `published`. */
const overallPodiumSchema = new mongoose.Schema(
  {
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true, unique: true },
    rankBy: { type: String, enum: ['medals', 'points'], default: 'medals' },
    // Number of teams on the podium.
    size: { type: Number, enum: [3, 5], default: 3 },
    // Places the admin filled by hand; every other place follows the calculated ranking.
    overrides: {
      type: [new mongoose.Schema({ place: { type: Number, required: true }, teamKey: { type: String, required: true } }, { _id: false })],
      default: [],
    },
    published: { type: Boolean, default: false },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.models.OverallPodium || mongoose.model('OverallPodium', overallPodiumSchema);

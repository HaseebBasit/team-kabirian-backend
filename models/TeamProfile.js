const mongoose = require('mongoose');

/**
 * What is known about a team beyond its registrations: city and flag (scripts/import-team-cities.js) and
 * the coach shown on the overall podium. Found by `teamKey` (utils/teamKey.js), never by the exact spelling.
 */
const teamProfileSchema = new mongoose.Schema(
  {
    teamKey: { type: String, required: true, unique: true },
    teamName: { type: String, required: true, trim: true },
    teamCity: { type: String, default: '', trim: true },
    // '' = not known, so a profile that only holds a coach never decides a flag.
    countryCode: { type: String, default: '', lowercase: true, match: /^([a-z]{2})?$/ },
    // Name to print on the podium; '' = teamName.
    displayName: { type: String, default: '', trim: true },
    coachName: { type: String, default: '', trim: true },
    coachPhotoUrl: { type: String, default: '', trim: true },
  },
  { timestamps: true }
);

module.exports = mongoose.models.TeamProfile || mongoose.model('TeamProfile', teamProfileSchema);

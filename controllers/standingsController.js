const mongoose = require('mongoose');
const Event = require('../models/Event');
const OverallPodium = require('../models/OverallPodium');
const Registration = require('../models/Registration');
const ResultCard = require('../models/ResultCard');
const TeamProfile = require('../models/TeamProfile');
const { fromPublicCache, clearPublicCache } = require('../utils/publicCache');
const { computeStandings, resolvePodium } = require('../utils/standings');
const { teamKey } = require('../utils/teamKey');

const PUBLIC_EVENT_STATUSES = ['upcoming', 'live', 'closed', 'ended'];
const DEFAULT_SETTINGS = { rankBy: 'medals', size: 3, overrides: [], published: false, publishedAt: null };

const isObjectId = (val) => typeof val === 'string' && /^[a-f\d]{24}$/i.test(val);
const badRequest = (res, message) => res.status(400).json({ success: false, message });
const cleanText = (raw, max) => (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const settingsOf = (doc) => {
  const { rankBy, size, overrides, published, publishedAt } = { ...DEFAULT_SETTINGS, ...(doc || {}) };
  return { rankBy, size, overrides, published, publishedAt };
};

/** Team head of each registered team of an event, by team key; approved registrations win. */
async function loadCoachNames(eventId) {
  const registrations = await Registration.collection
    .find(
      { eventId: { $in: [String(eventId), new mongoose.Types.ObjectId(String(eventId))] } },
      { projection: { teamName: 1, coachName: 1, registrationStatus: 1 } }
    )
    .toArray();
  const coaches = new Map();
  for (const approved of [true, false]) {
    for (const reg of registrations) {
      const key = teamKey(reg.teamName);
      const name = cleanText(reg.coachName, 80);
      if ((reg.registrationStatus === 'approved') === approved && key && name && !coaches.has(key)) coaches.set(key, name);
    }
  }
  return coaches;
}

/** Standings of the given cards with the podium, whose places carry the coach's name and photo. */
function buildResults(cards, profiles, coaches, settings) {
  const { standings: ranked, medalsWithoutTeam } = computeStandings(cards, profiles, settings.rankBy);
  const { podium, standings } = resolvePodium(ranked, settings);
  const profileOf = new Map(profiles.map((p) => [p.teamKey, p]));
  return {
    standings,
    medalsWithoutTeam,
    podium: podium.map((team) => ({
      ...team,
      coachName: profileOf.get(team.teamKey)?.coachName || coaches.get(team.teamKey) || '',
      coachPhotoUrl: profileOf.get(team.teamKey)?.coachPhotoUrl || '',
    })),
  };
}

const loadProfiles = () => TeamProfile.find().select('-_id -createdAt -updatedAt -__v').lean();

/** Everything the admin tab shows: the standings of all cards (drafts included) and of published cards only. */
async function loadAdminStandings(eventId) {
  const [cards, profiles, coaches, saved] = await Promise.all([
    ResultCard.find({ eventId }).select('rows published').lean(),
    loadProfiles(),
    loadCoachNames(eventId),
    OverallPodium.findOne({ eventId }).lean(),
  ]);
  const settings = settingsOf(saved);
  const live = cards.filter((card) => card.published);
  return {
    settings,
    cards: { total: cards.length, published: live.length },
    all: buildResults(cards, profiles, coaches, settings),
    published: buildResults(live, profiles, coaches, settings),
  };
}

// ==========================================
// GET /admin/standings?eventId= — overall team standings and podium, drafts included
// ==========================================
exports.getAdminStandings = async (req, res) => {
  try {
    const { eventId } = req.query;
    if (!isObjectId(eventId)) return badRequest(res, 'A valid eventId is required.');
    return res.status(200).json({ success: true, data: await loadAdminStandings(eventId) });
  } catch (error) {
    console.error('getAdminStandings Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load the team standings.' });
  }
};

/** Returns { overrides } ready to save, or { error }. */
function parseOverrides(raw, size, standings) {
  if (!Array.isArray(raw)) return { error: 'Podium places must be a list.' };
  const known = new Set(standings.map((team) => team.teamKey));
  const places = new Set();
  const teams = new Set();
  const overrides = [];
  for (const item of raw) {
    const place = Number(item?.place);
    const key = cleanText(item?.teamKey, 200);
    if (!Number.isInteger(place) || place < 1 || place > size) return { error: `Places go from 1 to ${size}.` };
    if (!known.has(key)) return { error: 'Choose a team that has won a medal.' };
    if (places.has(place)) return { error: `Place ${place} is filled twice.` };
    if (teams.has(key)) return { error: 'One team cannot take two places.' };
    places.add(place);
    teams.add(key);
    overrides.push({ place, teamKey: key });
  }
  return { overrides };
}

// ==========================================
// PUT /admin/standings/settings — ranking method, podium size, hand-picked places and the announcement
// Body: { eventId, rankBy?, size?, overrides?: [{ place, teamKey }], published? }
// ==========================================
exports.saveStandingsSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const { eventId } = body;
    if (!isObjectId(eventId)) return badRequest(res, 'A valid eventId is required.');
    if (!(await Event.exists({ _id: eventId }))) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }

    const current = await loadAdminStandings(eventId);
    const update = {};
    if (body.rankBy !== undefined) {
      if (!['medals', 'points'].includes(body.rankBy)) return badRequest(res, 'Rank by medals or by points.');
      update.rankBy = body.rankBy;
    }
    if (body.size !== undefined) {
      if (![3, 5].includes(body.size)) return badRequest(res, 'The podium holds 3 or 5 teams.');
      update.size = body.size;
    }
    const size = update.size ?? current.settings.size;
    if (body.overrides !== undefined) {
      const { overrides, error } = parseOverrides(body.overrides, size, current.all.standings);
      if (error) return badRequest(res, error);
      update.overrides = overrides;
    } else if (update.size !== undefined) {
      update.overrides = current.settings.overrides.filter(({ place }) => place <= size);
    }
    if (body.published !== undefined) {
      update.published = body.published === true;
      if (update.published && current.published.standings.length === 0) {
        return badRequest(res, 'Publish at least one result card first: the website counts published cards only.');
      }
      if (update.published && !current.settings.published) update.publishedAt = new Date();
    }

    await OverallPodium.updateOne({ eventId }, { $set: update }, { upsert: true, runValidators: true });
    clearPublicCache();
    return res.status(200).json({ success: true, message: 'Saved.', data: await loadAdminStandings(eventId) });
  } catch (error) {
    console.error('saveStandingsSettings Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// GET /admin/team-profiles — saved city, flag and coach of every team
// ==========================================
exports.getTeamProfiles = async (_req, res) => {
  try {
    const data = await loadProfiles();
    return res.status(200).json({ success: true, count: data.length, data });
  } catch (error) {
    console.error('getTeamProfiles Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load the teams.' });
  }
};

/** Only pictures in our own Cloudinary account, so the public page never loads a stranger's address. */
const isOwnPhoto = (url) =>
  url.startsWith(`https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload/`) && !/[\s"'<>\\]/.test(url);

// ==========================================
// PUT /admin/team-profiles — what the podium shows for a team
// Body: { teamName, displayName?, coachName?, coachPhotoUrl? }  ('' clears a field)
// ==========================================
exports.saveTeamProfile = async (req, res) => {
  try {
    const body = req.body || {};
    const teamName = cleanText(body.teamName, 100);
    const key = teamKey(teamName);
    if (!key) return badRequest(res, 'Team name is required.');

    const update = {};
    if (body.displayName !== undefined) update.displayName = cleanText(body.displayName, 100);
    if (body.coachName !== undefined) update.coachName = cleanText(body.coachName, 80);
    if (body.coachPhotoUrl !== undefined) {
      const url = cleanText(body.coachPhotoUrl, 500);
      if (url && !isOwnPhoto(url)) return badRequest(res, 'Upload the coach photo again.');
      update.coachPhotoUrl = url;
    }
    if (Object.keys(update).length === 0) return badRequest(res, 'Nothing to save.');

    const profile = await TeamProfile.findOneAndUpdate(
      { teamKey: key },
      { $set: update, $setOnInsert: { teamName } },
      { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true }
    ).lean();
    clearPublicCache();
    return res.status(200).json({ success: true, message: 'Coach details saved.', data: profile });
  } catch (error) {
    console.error('saveTeamProfile Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

async function loadPublicStandings(eventId) {
  const announced = await OverallPodium.find({ published: true, ...(eventId ? { eventId } : {}) })
    .populate({ path: 'eventId', select: 'title eventDate status' })
    .sort({ publishedAt: -1 })
    .lean();
  const saved = announced.find((doc) => doc.eventId && PUBLIC_EVENT_STATUSES.includes(doc.eventId.status));
  if (!saved) return null;

  const event = saved.eventId;
  const [cards, profiles, coaches] = await Promise.all([
    ResultCard.find({ eventId: event._id, published: true }).select('rows').lean(),
    loadProfiles(),
    loadCoachNames(event._id),
  ]);
  const settings = settingsOf(saved);
  const { podium, standings } = buildResults(cards, profiles, coaches, settings);
  if (standings.length === 0) return null;
  const forWebsite = ({ rank, displayName, city, countryCode, gold, silver, bronze1, bronze2, total, points }) => ({
    rank, teamName: displayName, city, countryCode, gold, silver, bronze1, bronze2, total, points,
  });
  return {
    event: { _id: event._id, title: event.title, eventDate: event.eventDate },
    rankBy: settings.rankBy,
    podium: podium.map((team) => ({
      ...forWebsite(team),
      place: team.place,
      coachName: team.coachName,
      coachPhotoUrl: team.coachPhotoUrl,
    })),
    standings: standings.map(forWebsite),
  };
}

// ==========================================
// GET /results/standings[?eventId=] — the announced standings; data is null until an admin publishes them.
// Without eventId: the latest announcement. Draft cards are never counted here.
// ==========================================
exports.getPublicStandings = async (req, res) => {
  try {
    const { eventId } = req.query;
    if (eventId !== undefined && !isObjectId(eventId)) return badRequest(res, 'Invalid event ID.');
    const id = eventId ? eventId.toLowerCase() : '';
    const data = await fromPublicCache(`standings:${id}`, () => loadPublicStandings(id));
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error('getPublicStandings Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load the team standings.' });
  }
};

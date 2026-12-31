const mongoose = require('mongoose');
const Event = require('../models/Event');
const ResultCard = require('../models/ResultCard');
const { cleanStr } = require('../utils/categoryMatcher');
const { fromPublicCache, clearPublicCache } = require('../utils/publicCache');
const { RANKED_POSITIONS, MAX_POOLS, normalizePosition, parsePool } = require('../utils/resultPositions');

const PUBLIC_EVENT_STATUSES = ['upcoming', 'live', 'closed', 'ended'];

const isObjectId = (val) => typeof val === 'string' && /^[a-f\d]{24}$/i.test(val);
const badRequest = (res, message) => res.status(400).json({ success: false, message });
const cleanText = (raw, max) =>
  ['string', 'number'].includes(typeof raw) ? String(raw).replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Returns { rows } in podium order, or { error }. Rows without a name are treated as empty. */
function parseRows(raw) {
  if (!Array.isArray(raw)) return { error: 'Result rows are required.' };
  if (raw.length > RANKED_POSITIONS.length) return { error: `A card holds ${RANKED_POSITIONS.length} rows at most.` };

  const byPosition = new Map();
  for (const row of raw) {
    const name = cleanText(row?.name, 80);
    if (!name) continue;
    const position = normalizePosition(row.position);
    if (!RANKED_POSITIONS.includes(position)) {
      return { error: 'Position must be Gold, Silver, 1st Bronze or 2nd Bronze.' };
    }
    if (byPosition.has(position)) return { error: `${position} is used more than once.` };
    const countryCode = cleanText(row.countryCode, 10).toLowerCase() || 'pk';
    if (!/^[a-z]{2}$/.test(countryCode)) return { error: `Invalid country code for ${name}.` };
    byPosition.set(position, {
      position,
      name,
      team: cleanText(row.team, 100),
      city: cleanText(row.city, 60),
      countryCode,
      athleteId: cleanText(row.athleteId, 40),
    });
  }
  return { rows: RANKED_POSITIONS.filter((p) => byPosition.has(p)).map((p) => byPosition.get(p)) };
}

// ==========================================
// GET /admin/result-cards?eventId= — every saved card of an event, drafts included
// ==========================================
exports.getAdminResultCards = async (req, res) => {
  try {
    const { eventId } = req.query;
    if (!isObjectId(eventId)) return badRequest(res, 'A valid eventId is required.');
    const cards = await ResultCard.find({ eventId }).sort({ updatedAt: -1 }).lean();
    return res.status(200).json({ success: true, count: cards.length, data: cards });
  } catch (error) {
    console.error('getAdminResultCards Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load result cards.' });
  }
};

// ==========================================
// POST /admin/result-cards — create or replace the card of one division / pool
// Body: { eventId, categoryId, categoryName, subCategory, pool, declaredBy, published,
//         rows: [{ position, name, team, city, countryCode, athleteId? }] }
// ==========================================
exports.saveResultCard = async (req, res) => {
  try {
    const body = req.body || {};
    if (!isObjectId(body.eventId)) return badRequest(res, 'A valid eventId is required.');
    const categoryId = cleanText(body.categoryId, 60);
    const categoryName = cleanText(body.categoryName, 150);
    const subCategory = cleanText(body.subCategory, 150);
    if (!categoryName) return badRequest(res, 'Category is required.');

    const pool = parsePool(body.pool);
    if (Number.isNaN(pool)) return badRequest(res, `Pool must be between 1 and ${MAX_POOLS}.`);

    const { rows, error } = parseRows(body.rows);
    if (error) return badRequest(res, error);
    const published = body.published === true;
    if (published && rows.length === 0) return badRequest(res, 'Add at least one winner before publishing.');

    if (!(await Event.exists({ _id: body.eventId }))) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }

    const cardKey = [body.eventId.toLowerCase(), categoryId || cleanStr(categoryName), cleanStr(subCategory), pool || 0].join('|');
    const update = {
      $set: {
        eventId: new mongoose.Types.ObjectId(body.eventId),
        categoryId,
        categoryName,
        subCategory,
        pool,
        declaredBy: cleanText(body.declaredBy, 80),
        rows,
        published,
      },
    };
    const save = () =>
      ResultCard.findOneAndUpdate({ cardKey }, update, {
        upsert: true,
        returnDocument: 'after',
        runValidators: true,
        setDefaultsOnInsert: true,
      }).lean();

    let card;
    try {
      card = await save();
    } catch (err) {
      if (err?.code !== 11000) throw err;
      card = await save(); // two admins created the same card at once: update the one that won
    }
    clearPublicCache();

    return res.status(200).json({
      success: true,
      message: published ? 'Result card published on the website.' : 'Result card saved as a private draft.',
      data: card,
    });
  } catch (error) {
    console.error('saveResultCard Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

/** Filter for the cards of a bulk request, or { error }. */
function parseBulkTarget(body) {
  if (body.cardIds !== undefined) {
    const valid = Array.isArray(body.cardIds) && body.cardIds.length > 0 && body.cardIds.length <= 200;
    if (!valid || !body.cardIds.every(isObjectId)) return { error: 'Choose the result cards first.' };
    return { matches: { _id: { $in: body.cardIds.map((id) => new mongoose.Types.ObjectId(id)) } }, belongs: () => true };
  }

  const category = cleanText(body.category, 150);
  const subCategory = cleanText(body.subCategory, 150);
  if (!isObjectId(body.eventId)) return { error: 'A valid eventId is required.' };
  if (!category || !subCategory) return { error: 'Category and sub-category are required.' };
  const pool = parsePool(body.pool);
  if (Number.isNaN(pool)) return { error: `Pool must be between 1 and ${MAX_POOLS}.` };
  return {
    matches: { eventId: new mongoose.Types.ObjectId(body.eventId), ...(pool ? { pool } : {}) },
    belongs: (card) =>
      (card.categoryId === category || cleanStr(card.categoryName) === cleanStr(category)) &&
      cleanStr(card.subCategory) === cleanStr(subCategory),
  };
}

// ==========================================
// POST /admin/result-cards/bulk-publish — put the draft cards of one division on the website
// Body: { cardIds: [...] } or { eventId, category (name or id), subCategory, pool? }
// ==========================================
exports.bulkPublishResultCards = async (req, res) => {
  try {
    const { matches, belongs, error } = parseBulkTarget(req.body || {});
    if (error) return badRequest(res, error);

    const drafts = (
      await ResultCard.find({ ...matches, published: false }).select('categoryId categoryName subCategory rows.name').lean()
    ).filter(belongs);
    const ids = drafts.filter((card) => card.rows.length > 0).map((card) => card._id);
    const empty = drafts.length - ids.length;
    if (ids.length === 0) {
      return badRequest(res, empty ? 'These drafts have no winners yet.' : 'There are no draft cards to publish here.');
    }

    // The winners are checked again, in case another admin emptied a card in the meantime.
    await ResultCard.updateMany({ _id: { $in: ids }, 'rows.0': { $exists: true } }, { $set: { published: true } });
    clearPublicCache();
    const published = await ResultCard.find({ _id: { $in: ids }, published: true }).distinct('_id');
    return res.status(200).json({
      success: true,
      message:
        `${published.length} result ${published.length === 1 ? 'card' : 'cards'} published on the website.` +
        (empty ? ` ${empty} without winners stayed private.` : ''),
      data: { publishedIds: published },
    });
  } catch (error) {
    console.error('bulkPublishResultCards Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// POST /admin/result-cards/bulk-unpublish — take live cards off the website; they stay saved as private drafts
// Body: the same as bulk-publish
// ==========================================
exports.bulkUnpublishResultCards = async (req, res) => {
  try {
    const { matches, belongs, error } = parseBulkTarget(req.body || {});
    if (error) return badRequest(res, error);

    const live = await ResultCard.find({ ...matches, published: true }).select('categoryId categoryName subCategory').lean();
    const ids = live.filter(belongs).map((card) => card._id);
    if (ids.length === 0) return badRequest(res, 'There are no live cards to move here.');

    await ResultCard.updateMany({ _id: { $in: ids } }, { $set: { published: false } });
    clearPublicCache();
    return res.status(200).json({
      success: true,
      message: `${ids.length} result ${ids.length === 1 ? 'card' : 'cards'} moved to private. The website no longer shows ${ids.length === 1 ? 'it' : 'them'}.`,
      data: { unpublishedIds: ids },
    });
  } catch (error) {
    console.error('bulkUnpublishResultCards Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

async function loadPublicCards() {
  const cards = await ResultCard.find({ published: true })
    .select('eventId categoryId categoryName subCategory pool declaredBy rows updatedAt')
    .populate({ path: 'eventId', select: 'title eventDate status' })
    .sort({ categoryName: 1, subCategory: 1, pool: 1 })
    .lean();
  return cards
    .filter((card) => card.eventId && PUBLIC_EVENT_STATUSES.includes(card.eventId.status))
    .map((card) => ({
      _id: card._id,
      event: { _id: card.eventId._id, title: card.eventId.title, eventDate: card.eventId.eventDate },
      categoryId: card.categoryId,
      categoryName: card.categoryName,
      subCategory: card.subCategory,
      pool: card.pool ?? null,
      declaredBy: card.declaredBy,
      rows: card.rows.map(({ position, name, team, city, countryCode }) => ({ position, name, team, city, countryCode })),
      updatedAt: card.updatedAt,
    }));
}

// ==========================================
// GET /results/cards[?eventId=] — published cards only
// ==========================================
exports.getPublicResultCards = async (req, res) => {
  try {
    const { eventId } = req.query;
    if (eventId !== undefined && !isObjectId(eventId)) return badRequest(res, 'Invalid event ID.');

    const all = await fromPublicCache('cards', loadPublicCards);
    const data = eventId ? all.filter((card) => String(card.event._id) === eventId.toLowerCase()) : all;
    return res.status(200).json({ success: true, count: data.length, data });
  } catch (error) {
    console.error('getPublicResultCards Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load result cards.' });
  }
};

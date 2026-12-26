const mongoose = require('mongoose');
const Event = require('../models/Event');
const Category = require('../models/Category');
const Registration = require('../models/Registration');
const Result = require('../models/Result');
const {
  cleanStr,
  findTargetAthlete,
  findTargetAthleteCategory,
} = require('../utils/categoryMatcher');

const RESULT_SLOT_FIELDS = ['score', 'resultPosition', 'pool', 'resultNotes', 'isResultPublished'];

/**
 * Builds a MongoDB dot-notation `$set` map for a single athlete + category slot so concurrent
 * judges scoring different athletes/categories/pools within the same Registration document
 * never overwrite each other (no full `athletes` array replace via `reg.save()`).
 */
function buildSlotAtomicSet(athlete, athleteIndex, catTarget, patch = {}) {
  const fields = {};
  RESULT_SLOT_FIELDS.forEach((key) => {
    if (patch[key] !== undefined) fields[key] = patch[key];
  });
  const setOps = {};
  if (Object.keys(fields).length === 0 || athleteIndex < 0) return setOps;

  if (catTarget.isLegacySingle || catTarget.catIndex < 0) {
    Object.keys(fields).forEach((key) => {
      setOps[`athletes.${athleteIndex}.${key}`] = fields[key];
    });
    return setOps;
  }

  const idx = catTarget.catIndex;
  ['categories', 'selectedCategories'].forEach((arrayKey) => {
    if (!Array.isArray(athlete[arrayKey]) || athlete[arrayKey].length <= idx) return;
    const entry = athlete[arrayKey][idx];
    if (typeof entry === 'object' && entry !== null) {
      Object.keys(fields).forEach((key) => {
        setOps[`athletes.${athleteIndex}.${arrayKey}.${idx}.${key}`] = fields[key];
      });
    } else {
      const id = String(entry || catTarget.categoryId || '');
      setOps[`athletes.${athleteIndex}.${arrayKey}.${idx}`] = {
        categoryId: id,
        _id: id,
        categoryName: catTarget.categoryName || '',
        name: catTarget.categoryName || '',
        subCategory: catTarget.subCategory || '',
        division: catTarget.subCategory || '',
        ...fields,
      };
    }
  });

  if (Array.isArray(athlete.categoryVideos)) {
    athlete.categoryVideos.forEach((cv, cvIdx) => {
      if (cv && cv.categoryIndex === idx) {
        Object.keys(fields).forEach((key) => {
          setOps[`athletes.${athleteIndex}.categoryVideos.${cvIdx}.${key}`] = fields[key];
        });
      }
    });
  }

  return setOps;
}

async function atomicUpdateSlot(reg, athlete, athleteIndex, catTarget, patch) {
  const setOps = buildSlotAtomicSet(athlete, athleteIndex, catTarget, patch);
  if (Object.keys(setOps).length === 0) return;
  await Registration.updateOne({ _id: reg._id }, { $set: setOps });
}
const {
  RANKED_POSITIONS,
  MAX_POOLS,
  normalizePosition,
  parseScore,
  parsePool,
  cleanNotes,
} = require('../utils/resultPositions');

const MAX_SLOTS_PER_REQUEST = 2000;

const isObjectId = (val) => Boolean(val) && mongoose.Types.ObjectId.isValid(String(val));
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const regEventIdStr = (reg) => String(reg?.eventId?._id || reg?.eventId || '');
const badRequest = (res, message) => res.status(400).json({ success: false, message });

let categoryNameCache = { at: 0, map: {} };
async function getCategoryNameMap() {
  if (Date.now() - categoryNameCache.at < 60000) return categoryNameCache.map;
  const docs = await Category.find().select('_id name title').lean();
  const map = {};
  docs.forEach((c) => {
    map[String(c._id)] = c.name || c.title || '';
  });
  categoryNameCache = { at: Date.now(), map };
  return map;
}

/**
 * Resolves the (athlete + category) slot inside an already loaded registration document.
 * Returns { athlete, athleteIndex, catTarget } or null.
 */
function resolveSlotInRegistration(reg, slot, categoryNameMap) {
  const { athlete, athleteIndex } = findTargetAthlete(reg.athletes, {
    athleteId: slot.athleteId,
    athleteIndex: slot.athleteIndex,
    athleteName: slot.athleteName || slot.playerName,
  });
  if (!athlete) return null;
  if (slot.playerName && !sameName(athlete.name, slot.playerName)) return null;

  const catTarget = findTargetAthleteCategory(athlete, {
    categoryId: slot.categoryId,
    categoryIndex: slot.categoryIndex,
    categoryName: slot.categoryName,
    subCategory: slot.subCategory,
    categoryNameMap,
  });
  if (!catTarget) return null;
  return { athlete, athleteIndex, catTarget };
}

/**
 * Finds the registration slot a result belongs to. Uses the stored registrationId when present;
 * legacy results (no registrationId) are matched by event + athlete name (+ team name), and only
 * when exactly one athlete matches, so a name shared by two teams is never guessed.
 */
async function findSlotForResult(result, categoryNameMap) {
  const slotQuery = {
    athleteId: result.athleteId || undefined,
    athleteIndex: result.athleteIndex ?? undefined,
    playerName: result.playerName,
    categoryId: result.categoryId || undefined,
    categoryIndex: result.categoryIndex ?? undefined,
    categoryName: result.categoryName,
    subCategory: result.subCategory,
  };

  if (result.registrationId) {
    const reg = await Registration.findById(result.registrationId);
    if (!reg || regEventIdStr(reg) !== String(result.eventId)) return null;
    const slot = resolveSlotInRegistration(reg, slotQuery, categoryNameMap);
    return slot ? { reg, ...slot } : null;
  }

  const eventId = String(result.eventId);
  const regs = await Registration.find({
    $or: [{ eventId: new mongoose.Types.ObjectId(eventId) }, { eventId }],
    registrationStatus: { $ne: 'draft' },
  });
  const matches = [];
  for (const reg of regs) {
    if (result.teamName && reg.teamName && !sameName(reg.teamName, result.teamName)) continue;
    const slot = resolveSlotInRegistration(
      reg,
      { ...slotQuery, athleteId: undefined, athleteIndex: undefined },
      categoryNameMap
    );
    if (slot) matches.push({ reg, ...slot });
  }
  return matches.length === 1 ? matches[0] : null;
}

/** Copies a result's fields onto its registration slot (best effort; the Result stays the source of truth). */
async function syncResultToSlot(result, categoryNameMap) {
  try {
    const found = await findSlotForResult(result, categoryNameMap);
    if (!found) return false;
    await atomicUpdateSlot(found.reg, found.athlete, found.athleteIndex, found.catTarget, {
      score: scoreValue(result.score),
      resultPosition: result.position || '',
      pool: result.pool ?? null,
      resultNotes: result.resultNotes || '',
      isResultPublished: Boolean(result.isPublished),
    });
    return true;
  } catch (err) {
    console.warn('syncResultToSlot warning:', err.message);
    return false;
  }
}

function scoreValue(raw) {
  const value = typeof raw === 'number' ? raw : parseScore(raw);
  return typeof value === 'number' && !Number.isNaN(value) ? value : null;
}

async function markEventResultsPublished(eventId) {
  await Event.findByIdAndUpdate(eventId, { $set: { isResultsPublished: true, resultsPublished: true } });
}

/** Result of the same slot: by id, then by registration + category index, then by names (legacy). */
async function findExistingResult({ eventId, resultId, registrationId, categoryIndex, teamName, playerName, categoryName, subCategory }) {
  if (isObjectId(resultId)) {
    const byId = await Result.findOne({ _id: resultId, eventId });
    if (byId) return byId;
  }

  const candidates = await Result.find({ eventId, playerName: String(playerName).trim(), categoryName });
  const sameSub = (r) => cleanStr(r.subCategory) === cleanStr(subCategory);
  if (registrationId) {
    const exact = candidates.find((r) => {
      if (!r.registrationId || String(r.registrationId) !== String(registrationId)) return false;
      const hasIndex = r.categoryIndex !== null && r.categoryIndex !== undefined && categoryIndex !== undefined;
      return hasIndex ? r.categoryIndex === categoryIndex : sameSub(r);
    });
    if (exact) return exact;
  } else {
    const bySub = candidates.find(sameSub);
    if (bySub) return bySub;
  }
  // Legacy records were keyed by event + player + category only; adopt that record instead of duplicating it.
  return (
    candidates.find(
      (r) => !r.registrationId && (!teamName || !r.teamName || sameName(r.teamName, teamName))
    ) || null
  );
}

// ==========================================
// POST /admin/results — save score / medal / notes for one athlete category slot
// ==========================================
exports.assignResult = async (req, res) => {
  try {
    const body = req.body || {};
    const { eventId } = body;
    const playerName = String(body.playerName || '').trim();
    if (!isObjectId(eventId) || !playerName) {
      return badRequest(res, 'A valid eventId and playerName are required.');
    }

    const position = normalizePosition(body.position);
    if (position === null) {
      return badRequest(res, 'Position must be Gold, Silver, 1st Bronze, 2nd Bronze or Participation.');
    }
    const score = parseScore(body.score);
    if (Number.isNaN(score)) return badRequest(res, 'Score must be a number between 0 and 100000.');
    if (!position && score === null) return badRequest(res, 'Enter a score or pick a medal / position.');

    let pool;
    if (body.pool !== undefined) {
      pool = parsePool(body.pool);
      if (Number.isNaN(pool)) return badRequest(res, `Pool must be between 1 and ${MAX_POOLS}.`);
    }

    const categoryNameMap = await getCategoryNameMap();
    const categoryName = String(body.categoryName || '').trim() || 'General';
    const subCategory = String(body.subCategory || '').trim() || 'Open';
    const categoryIndex =
      body.categoryIndex !== undefined && body.categoryIndex !== null && body.categoryIndex !== ''
        ? Number(body.categoryIndex)
        : undefined;

    // Resolve the exact registration slot when the caller identifies it.
    let slot = null;
    if (body.registrationId !== undefined && body.registrationId !== null && body.registrationId !== '') {
      if (!isObjectId(body.registrationId)) return badRequest(res, 'Invalid registrationId.');
      const reg = await Registration.findById(body.registrationId);
      if (!reg || regEventIdStr(reg) !== String(eventId)) {
        return res.status(404).json({ success: false, message: 'Registration not found for this event.' });
      }
      const resolved = resolveSlotInRegistration(
        reg,
        {
          athleteId: body.athleteId,
          athleteIndex: body.athleteIndex,
          playerName,
          categoryId: body.categoryId,
          categoryIndex,
          categoryName,
          subCategory,
        },
        categoryNameMap
      );
      if (!resolved) {
        return res.status(404).json({ success: false, message: 'Athlete category entry not found in this registration.' });
      }
      slot = { reg, ...resolved };
    }

    const existing = await findExistingResult({
      eventId,
      resultId: body.resultId,
      registrationId: slot ? slot.reg._id : null,
      categoryIndex: slot ? (slot.catTarget.isLegacySingle ? 0 : slot.catTarget.catIndex) : categoryIndex,
      teamName: slot ? slot.reg.teamName : body.teamName,
      playerName,
      categoryName,
      subCategory,
    });

    const slotPool = slot
      ? (() => {
          const entry = slot.catTarget.catEntry;
          const raw = entry && typeof entry === 'object' ? entry.pool : slot.athlete.pool;
          const parsed = parsePool(raw);
          return Number.isNaN(parsed) ? null : parsed;
        })()
      : null;

    const update = {
      eventId: new mongoose.Types.ObjectId(String(eventId)),
      categoryId: body.categoryId ? String(body.categoryId) : existing?.categoryId || '',
      categoryName,
      subCategory,
      teamName: String(slot?.reg.teamName || body.teamName || existing?.teamName || 'Registered Team').trim(),
      playerName,
      position,
      score,
      pool: pool !== undefined ? pool : slot ? slotPool : existing?.pool ?? null,
      resultNotes: body.resultNotes !== undefined ? cleanNotes(body.resultNotes) : existing?.resultNotes || '',
      isPublished: Boolean(body.isPublished),
    };
    if (slot) {
      update.registrationId = slot.reg._id;
      update.athleteId = slot.athlete._id ? String(slot.athlete._id) : '';
      update.athleteIndex = slot.athleteIndex;
      update.categoryIndex = slot.catTarget.isLegacySingle ? 0 : slot.catTarget.catIndex;
    }

    let saved;
    if (existing) {
      existing.set(update);
      saved = await existing.save();
    } else {
      saved = await Result.create(update);
    }

    if (slot) {
      await atomicUpdateSlot(slot.reg, slot.athlete, slot.athleteIndex, slot.catTarget, {
        score: saved.score,
        resultPosition: saved.position,
        pool: saved.pool,
        resultNotes: saved.resultNotes,
        isResultPublished: saved.isPublished,
      });
    } else {
      await syncResultToSlot(saved, categoryNameMap);
    }

    if (saved.isPublished) await markEventResultsPublished(eventId);

    return res.status(200).json({ success: true, message: 'Result saved.', data: saved });
  } catch (error) {
    console.error('assignResult Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// PUT /admin/results/:id/toggle-publish
// ==========================================
exports.toggleResultPublish = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return badRequest(res, 'Valid Result ID is required.');

    const existing = await Result.findById(id);
    if (!existing) return res.status(404).json({ success: false, message: 'Result not found.' });

    existing.isPublished = req.body && typeof req.body.isPublished === 'boolean'
      ? req.body.isPublished
      : !existing.isPublished;
    await existing.save();

    await syncResultToSlot(existing, await getCategoryNameMap());
    if (existing.isPublished) await markEventResultsPublished(existing.eventId);

    return res.status(200).json({ success: true, message: 'Result visibility updated.', data: existing });
  } catch (error) {
    console.error('toggleResultPublish Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// POST /admin/results/rank-pool — award medals inside one pool by score (high -> low)
// Body: { eventId, resultIds: [..] } — the results of the athletes in that pool (or division).
// ==========================================
exports.rankPoolResults = async (req, res) => {
  try {
    const { eventId, resultIds } = req.body || {};
    if (!isObjectId(eventId)) return badRequest(res, 'A valid eventId is required.');
    if (!Array.isArray(resultIds) || resultIds.length === 0) {
      return badRequest(res, 'Save scores for the athletes in this pool first.');
    }
    if (resultIds.length > MAX_SLOTS_PER_REQUEST || !resultIds.every(isObjectId)) {
      return badRequest(res, 'Invalid result list.');
    }

    const results = await Result.find({ _id: { $in: resultIds }, eventId });
    const scored = results
      .map((r) => ({ doc: r, value: scoreValue(r.score) }))
      .filter((r) => r.value !== null);
    if (scored.length === 0) return badRequest(res, 'None of these athletes has a numeric score yet.');

    // Highest score first; equal scores keep the order the results were first saved in.
    scored.sort((a, b) => b.value - a.value || a.doc.createdAt - b.doc.createdAt);

    const categoryNameMap = await getCategoryNameMap();
    const ties = [];
    for (let i = 0; i < scored.length; i++) {
      const position = RANKED_POSITIONS[i] || 'Participation';
      if (i > 0 && scored[i].value === scored[i - 1].value && i <= RANKED_POSITIONS.length) {
        ties.push({ score: scored[i].value, players: [scored[i - 1].doc.playerName, scored[i].doc.playerName] });
      }
      scored[i].doc.position = position;
      await scored[i].doc.save();
      await syncResultToSlot(scored[i].doc, categoryNameMap);
    }

    return res.status(200).json({
      success: true,
      message: `Positions awarded to ${scored.length} athlete(s) by score.`,
      data: scored.map((s) => s.doc),
      ties,
      unscored: results.length - scored.length,
    });
  } catch (error) {
    console.error('rankPoolResults Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

/**
 * Loads and resolves the slots listed by the admin UI for one event.
 * Each slot: { registrationId, athleteId, athleteIndex, categoryId, categoryIndex, categoryName, subCategory }.
 */
async function loadEventSlots(eventId, slots, defaults) {
  const regIds = [...new Set(slots.map((s) => String(s.registrationId)))];
  const regs = await Registration.find({ _id: { $in: regIds } });
  const regMap = new Map(regs.filter((r) => regEventIdStr(r) === String(eventId)).map((r) => [String(r._id), r]));
  const categoryNameMap = await getCategoryNameMap();

  const resolved = [];
  const seen = new Set();
  let unresolved = 0;
  for (const s of slots) {
    const reg = regMap.get(String(s.registrationId));
    const slot = reg
      ? resolveSlotInRegistration(
          reg,
          {
            athleteId: s.athleteId,
            athleteIndex: s.athleteIndex,
            categoryId: s.categoryId || defaults.categoryId,
            categoryIndex: s.categoryIndex,
            categoryName: s.categoryName || defaults.categoryName,
            subCategory: s.subCategory || defaults.subCategory,
          },
          categoryNameMap
        )
      : null;
    if (!slot) {
      unresolved++;
      continue;
    }
    const key = `${reg._id}:${slot.athleteIndex}:${slot.catTarget.catIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ reg, ...slot });
  }
  return { resolved, unresolved };
}

/** Mirrors pool changes onto the Result records of the same slots. */
async function syncPoolsToResults(eventId, categoryName, assignments) {
  const results = await Result.find({ eventId, categoryName });
  const ops = [];
  for (const { reg, athlete, catTarget, pool } of assignments) {
    const subKey = cleanStr(catTarget.subCategory);
    results
      .filter((r) => {
        if (!sameName(r.playerName, athlete.name)) return false;
        if (r.registrationId) {
          if (String(r.registrationId) !== String(reg._id)) return false;
          if (r.categoryIndex !== null && r.categoryIndex !== undefined && !catTarget.isLegacySingle) {
            return r.categoryIndex === catTarget.catIndex;
          }
        } else if (r.teamName && reg.teamName && !sameName(r.teamName, reg.teamName)) {
          return false;
        }
        return !subKey || !cleanStr(r.subCategory) || cleanStr(r.subCategory) === subKey;
      })
      .forEach((r) => ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: { pool } } } }));
  }
  if (ops.length > 0) await Result.bulkWrite(ops);
}

async function savePoolAssignmentsAtomically(assignments) {
  const opsByReg = new Map();
  for (const { reg, athlete, athleteIndex, catTarget, pool } of assignments) {
    const id = String(reg._id);
    const setOps = buildSlotAtomicSet(athlete, athleteIndex, catTarget, { pool });
    if (Object.keys(setOps).length === 0) continue;
    const existing = opsByReg.get(id) || {};
    opsByReg.set(id, { ...existing, ...setOps });
  }
  const bulkOps = [];
  for (const [id, setOps] of opsByReg.entries()) {
    bulkOps.push({ updateOne: { filter: { _id: new mongoose.Types.ObjectId(id) }, update: { $set: setOps } } });
  }
  if (bulkOps.length > 0) await Registration.bulkWrite(bulkOps);
}

function validateSlotRequest(body) {
  const { eventId, slots } = body || {};
  if (!isObjectId(eventId)) return 'A valid eventId is required.';
  if (!Array.isArray(slots) || slots.length === 0) return 'No athletes were sent for this division.';
  if (slots.length > MAX_SLOTS_PER_REQUEST) return 'Too many athletes in one request.';
  if (!slots.every((s) => s && isObjectId(s.registrationId))) return 'Every athlete needs a valid registrationId.';
  return null;
}

// ==========================================
// POST /admin/pools/auto-split
// Body: { eventId, categoryId, categoryName, subCategory, poolCount, slots: [...] }
// Splits the division's athletes evenly into poolCount pools (poolCount 0 clears all pools).
// Athletes are ordered by team, then name, and dealt round-robin, so pool sizes differ by at
// most one and athletes of the same team are spread across pools.
// ==========================================
exports.autoSplitPools = async (req, res) => {
  try {
    const invalid = validateSlotRequest(req.body);
    if (invalid) return badRequest(res, invalid);

    const { eventId, categoryId, categoryName, subCategory } = req.body;
    const poolCount = Number(req.body.poolCount);
    if (!Number.isInteger(poolCount) || poolCount < 0 || poolCount > MAX_POOLS) {
      return badRequest(res, `Number of pools must be between 1 and ${MAX_POOLS} (0 clears pools).`);
    }

    const { resolved, unresolved } = await loadEventSlots(eventId, req.body.slots, { categoryId, categoryName, subCategory });
    if (resolved.length === 0) {
      return res.status(404).json({ success: false, message: 'None of these athletes could be found in this event.' });
    }

    const effectivePools = Math.min(poolCount, resolved.length);
    resolved.sort(
      (a, b) =>
        String(a.reg.teamName || '').localeCompare(String(b.reg.teamName || '')) ||
        String(a.athlete.name || '').localeCompare(String(b.athlete.name || ''))
    );
    const assignments = resolved.map((entry, i) => ({
      ...entry,
      pool: effectivePools > 0 ? (i % effectivePools) + 1 : null,
    }));

    await savePoolAssignmentsAtomically(assignments);
    await syncPoolsToResults(eventId, String(categoryName || '').trim(), assignments);

    const pools = [];
    for (let p = 1; p <= effectivePools; p++) {
      pools.push({ pool: p, count: assignments.filter((a) => a.pool === p).length });
    }

    return res.status(200).json({
      success: true,
      message:
        effectivePools > 0
          ? `${assignments.length} athletes split into ${effectivePools} pools.`
          : `Pools cleared for ${assignments.length} athletes.`,
      data: { poolCount: effectivePools, pools, assigned: assignments.length, unresolved },
    });
  } catch (error) {
    console.error('autoSplitPools Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// PUT /admin/pools/assign — move one athlete category slot to a pool (pool null = unassigned)
// Body: { eventId, registrationId, athleteId, athleteIndex, categoryId, categoryIndex, categoryName, subCategory, pool }
// ==========================================
exports.assignPool = async (req, res) => {
  try {
    const body = req.body || {};
    const invalid = validateSlotRequest({ eventId: body.eventId, slots: [body] });
    if (invalid) return badRequest(res, invalid);

    const pool = parsePool(body.pool);
    if (Number.isNaN(pool)) return badRequest(res, `Pool must be between 1 and ${MAX_POOLS}, or empty to unassign.`);

    const { resolved } = await loadEventSlots(body.eventId, [body], body);
    if (resolved.length === 0) {
      return res.status(404).json({ success: false, message: 'Athlete category entry not found in this event.' });
    }

    const assignments = [{ ...resolved[0], pool }];
    await savePoolAssignmentsAtomically(assignments);
    await syncPoolsToResults(body.eventId, String(body.categoryName || '').trim(), assignments);

    return res.status(200).json({
      success: true,
      message: pool ? `${assignments[0].athlete.name} moved to Pool ${pool}.` : `${assignments[0].athlete.name} removed from pools.`,
      data: { pool },
    });
  } catch (error) {
    console.error('assignPool Error:', error);
    return res.status(500).json({ success: false, message: 'Server error. Please try again.' });
  }
};

// ==========================================
// GET /portal/results — published results of the signed-in team head's own athletes
// ==========================================
exports.getMyPublishedResults = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const regs = await Registration.find({
      $or: [{ userId }, { user: userId }, { 'teamId.userId': userId }, { createdBy: userId }],
    })
      .select('_id eventId teamName athletes.name')
      .lean();
    if (regs.length === 0) return res.status(200).json({ success: true, count: 0, data: [] });

    const regIds = regs.map((r) => r._id);
    const eventIds = [...new Set(regs.map(regEventIdStr).filter(isObjectId))];
    const rows = await Result.find({
      isPublished: true,
      $or: [
        { registrationId: { $in: regIds } },
        { registrationId: null, eventId: { $in: eventIds.map((id) => new mongoose.Types.ObjectId(id)) } },
      ],
    })
      .select('-resultNotes')
      .lean();

    // Legacy rows carry no registrationId: keep only those naming one of this user's athletes in that event.
    const namesByEvent = new Map();
    regs.forEach((r) => {
      const key = regEventIdStr(r);
      if (!namesByEvent.has(key)) namesByEvent.set(key, new Set());
      (r.athletes || []).forEach((a) => namesByEvent.get(key).add(String(a.name || '').trim().toLowerCase()));
    });
    const data = rows.filter(
      (row) =>
        row.registrationId ||
        namesByEvent.get(String(row.eventId))?.has(String(row.playerName || '').trim().toLowerCase())
    );

    return res.status(200).json({ success: true, count: data.length, data });
  } catch (error) {
    console.error('getMyPublishedResults Error:', error);
    return res.status(500).json({ success: false, message: 'Unable to load results.' });
  }
};

const dns = require('dns');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '../.env') });

const mongoose = require('mongoose');
const Registration = require('../models/Registration');
const Event = require('../models/Event');
const Category = require('../models/Category');

const ATHLETE_NAME_RE = /asif\s+rasheed/i;
const CLUB_NAME_RE = /cobra/i;
const OLD_CATEGORY_RE = /over\s*20\s*nunchuks/i;
const OLD_SUB_RE = /^over\s*20$/i;
const TARGET_CATEGORY_EXACT_RE = /over\s*40\s*single\s*nunchuks/i;
const TARGET_SINGLE_NUNCHUCKS_MALE_RE = /single\s*nunchucks\s*\(?\s*male\s*\)?/i;
const TARGET_SUB_VALUE = 'Over 40';

const isDryRun = process.argv.includes('--dry-run');

function resolveConnectUri(rawUri) {
  return new Promise((resolve) => {
    if (!rawUri || !rawUri.startsWith('mongodb+srv://')) {
      return resolve(rawUri);
    }
    try {
      const parsed = new URL(rawUri);
      dns.resolveSrv(`_mongodb._tcp.${parsed.hostname}`, (err, records) => {
        if (err || !Array.isArray(records) || records.length === 0) {
          return resolve(rawUri);
        }
        const hosts = records.map((r) => `${r.name}:${r.port}`).join(',');
        const params = new URLSearchParams(parsed.search);
        params.set('tls', 'true');
        if (!params.has('authSource')) params.set('authSource', 'admin');
        const directUri = `mongodb://${parsed.username}:${parsed.password}@${hosts}${parsed.pathname}?${params.toString()}`;
        return resolve(directUri);
      });
    } catch (e) {
      return resolve(rawUri);
    }
  });
}

function getCategorySubList(cat) {
  if (!cat || typeof cat !== 'object') return [];
  const raw = cat.subcategories ?? cat.subCategories ?? cat.subDivisions ?? cat.divisions ?? [];
  if (Array.isArray(raw)) {
    return raw
      .map((s) => (typeof s === 'string' ? s.trim() : String(s?.name || s?.title || '').trim()))
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

async function resolveTargetCategory(eventIdStr) {
  const allCats = await Category.find().lean();

  const findInList = (list, re) =>
    list.find(
      (c) =>
        (!eventIdStr || String(c.eventId?._id || c.eventId || '') === eventIdStr) &&
        re.test(String(c.name || c.title || ''))
    ) || list.find((c) => re.test(String(c.name || c.title || '')));

  // Priority 1: Dedicated "Over 40 Single Nunchuks" category if present
  const exactCat = findInList(allCats, TARGET_CATEGORY_EXACT_RE);
  if (exactCat) return { cat: exactCat, defaultSub: TARGET_SUB_VALUE };

  // Priority 2: "SINGLE NUNCHUCKS (MALE)" category containing "Over 40" subdivision
  const singleNunchucksCat = findInList(allCats, TARGET_SINGLE_NUNCHUCKS_MALE_RE);
  if (singleNunchucksCat) {
    const subs = getCategorySubList(singleNunchucksCat);
    const over40Sub = subs.find((s) => /^over\s*40$/i.test(s)) || TARGET_SUB_VALUE;
    return { cat: singleNunchucksCat, defaultSub: over40Sub };
  }

  // Fallback: Check embedded categories on Event documents
  const events = await Event.find().lean();
  for (const ev of events) {
    if (Array.isArray(ev.categories)) {
      const emb = ev.categories.find(
        (c) =>
          typeof c === 'object' &&
          c !== null &&
          (TARGET_CATEGORY_EXACT_RE.test(String(c.name || c.title || '')) ||
            TARGET_SINGLE_NUNCHUCKS_MALE_RE.test(String(c.name || c.title || '')))
      );
      if (emb) return { cat: emb, defaultSub: TARGET_SUB_VALUE };
    }
  }
  return null;
}

function isOldCategoryItem(item, deletedCatIdsSet) {
  if (!item) return false;
  if (typeof item === 'object') {
    const idStr = String(item.categoryId || item._id || item.id || '').trim();
    const nameStr = String(item.categoryName || item.name || item.title || '').trim();
    const subStr = String(
      item.subCategory || item.selectedSubcategory || item.division || item.subDivision || ''
    ).trim();
    return (
      OLD_CATEGORY_RE.test(nameStr) ||
      (idStr && deletedCatIdsSet.has(idStr)) ||
      (TARGET_SINGLE_NUNCHUCKS_MALE_RE.test(nameStr) && OLD_SUB_RE.test(subStr))
    );
  }
  const str = String(item).trim();
  return OLD_CATEGORY_RE.test(str) || deletedCatIdsSet.has(str);
}

function updateCategoryEntry(existingItem, targetCat, targetSub, ath) {
  const targetId = String(targetCat._id || targetCat.id || '');
  const targetName = String(targetCat.name || targetCat.title || 'SINGLE NUNCHUCKS (MALE)').trim();
  const base =
    typeof existingItem === 'object' && existingItem !== null ? { ...existingItem } : {};

  // Preserve any existing video fields on this category entry
  const preservedVideo = {};
  if (base.videoUrl !== undefined) preservedVideo.videoUrl = base.videoUrl;
  if (base.videoProvider !== undefined) preservedVideo.videoProvider = base.videoProvider;
  if (base.youtubeId !== undefined) preservedVideo.youtubeId = base.youtubeId;
  if (base.videoStatus !== undefined) preservedVideo.videoStatus = base.videoStatus;
  if (base.submittedAt !== undefined) preservedVideo.submittedAt = base.submittedAt;
  if (base.submissionVideoUrl !== undefined) preservedVideo.submissionVideoUrl = base.submissionVideoUrl;
  if (base.youtubeUrl !== undefined) preservedVideo.youtubeUrl = base.youtubeUrl;

  const isUSD = String(base.currency || ath.currency || '').toUpperCase() === 'USD';
  const targetFee = isUSD
    ? Number(targetCat.baseFeeUSD) > 0
      ? Number(targetCat.baseFeeUSD)
      : Number(base.fee) || 20
    : Number(targetCat.fee ?? targetCat.baseFee ?? targetCat.entryFee ?? base.fee ?? 0);

  return {
    ...base,
    categoryId: targetId,
    _id: targetId,
    id: targetId,
    categoryName: targetName,
    name: targetName,
    subCategory: targetSub,
    selectedSubcategory: targetSub,
    division: targetSub,
    fee: targetFee,
    ...preservedVideo,
  };
}

async function runMigration() {
  const rawMongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!rawMongoUri) {
    throw new Error('MONGO_URI / MONGODB_URI is not defined in backend-cloned/.env');
  }

  console.log(`Connecting to MongoDB... (${isDryRun ? 'DRY RUN' : 'LIVE MIGRATION'})`);
  const connectUri = await resolveConnectUri(rawMongoUri);
  await mongoose.connect(connectUri, { serverSelectionTimeoutMS: 15000 });
  console.log('Connected to DB:', mongoose.connection.name);

  const candidates = await Registration.find({
    $or: [
      { 'athletes.name': ATHLETE_NAME_RE },
      { teamName: CLUB_NAME_RE },
    ],
  });

  console.log(`\nFound ${candidates.length} candidate registration(s) matching athlete/club filter.\n`);

  const allExistingCategories = await Category.find().select('_id name eventId').lean();
  const existingCatIdSet = new Set(allExistingCategories.map((c) => String(c._id)));

  let updatedRegsCount = 0;
  let updatedAthletesCount = 0;

  for (const reg of candidates) {
    const regIdStr = String(reg._id);
    const eventIdStr = String(reg.eventId?._id || reg.eventId || '');
    const clubName = reg.teamName || reg.coachName || '(Unknown Club)';
    const isCobraClub = CLUB_NAME_RE.test(clubName);

    const matchingAthletes = (reg.athletes || []).filter((a) =>
      ATHLETE_NAME_RE.test(String(a?.name || ''))
    );

    if (matchingAthletes.length === 0) {
      continue;
    }

    console.log(`=== Registration ${regIdStr} ===`);
    console.log(`Club / Team Name: ${clubName} (Cobra match: ${isCobraClub})`);
    console.log(`Event ID: ${eventIdStr || 'N/A'} | Status: ${reg.registrationStatus || reg.status}`);

    const resolvedTarget = await resolveTargetCategory(eventIdStr);
    if (!resolvedTarget) {
      console.error(`  [ERROR] Target category not found for event ${eventIdStr}. Skipping.`);
      continue;
    }

    const { cat: targetCat, defaultSub: targetSub } = resolvedTarget;
    const targetCatId = String(targetCat._id || targetCat.id || '');
    const targetCatName = String(targetCat.name || targetCat.title || '').trim();
    console.log(
      `  Target Category Resolved: "${targetCatName}" / Division: "${targetSub}" (_id: ${targetCatId}, fee: ${
        targetCat.fee ?? targetCat.baseFee ?? 0
      })`
    );

    let regModified = false;

    for (let aIdx = 0; aIdx < (reg.athletes || []).length; aIdx++) {
      const ath = reg.athletes[aIdx];
      if (!ATHLETE_NAME_RE.test(String(ath?.name || ''))) continue;

      console.log(`\n  Athlete [${aIdx}]: "${ath.name}" (_id: ${ath._id || 'N/A'})`);
      console.log('  BEFORE categories:', JSON.stringify(ath.categories || []));
      console.log('  BEFORE selectedCategories:', JSON.stringify(ath.selectedCategories || []));
      if (Array.isArray(ath.categoryVideos) && ath.categoryVideos.length > 0) {
        console.log('  BEFORE categoryVideos:', JSON.stringify(ath.categoryVideos));
      }
      console.log('  BEFORE root:', {
        categoryId: ath.categoryId,
        categoryName: ath.categoryName,
        subCategory: ath.subCategory,
        selectedSubcategory: ath.selectedSubcategory,
        division: ath.division,
        subDivision: ath.subDivision,
        belt: ath.belt,
        videoUrl: ath.videoUrl,
        videoProvider: ath.videoProvider,
        youtubeId: ath.youtubeId,
        videoStatus: ath.videoStatus,
      });

      const deletedIds = new Set();
      [...(ath.categories || []), ...(ath.selectedCategories || [])].forEach((entry) => {
        if (typeof entry === 'object' && entry !== null) {
          const eid = String(entry.categoryId || entry._id || entry.id || '').trim();
          const ename = String(entry.categoryName || entry.name || '').trim();
          if (OLD_CATEGORY_RE.test(ename) && eid && !existingCatIdSet.has(eid)) {
            deletedIds.add(eid);
          }
        }
      });

      let athChanged = false;

      if (Array.isArray(ath.categories) && ath.categories.length > 0) {
        ath.categories = ath.categories.map((item) => {
          if (isOldCategoryItem(item, deletedIds)) {
            athChanged = true;
            return updateCategoryEntry(item, targetCat, targetSub, ath);
          }
          return item;
        });
      }

      if (Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > 0) {
        ath.selectedCategories = ath.selectedCategories.map((item) => {
          if (isOldCategoryItem(item, deletedIds)) {
            athChanged = true;
            return updateCategoryEntry(item, targetCat, targetSub, ath);
          }
          return item;
        });
      }

      if (Array.isArray(ath.categoryVideos) && ath.categoryVideos.length > 0) {
        ath.categoryVideos = ath.categoryVideos.map((cv) => {
          if (isOldCategoryItem(cv, deletedIds)) {
            athChanged = true;
            return {
              ...cv,
              categoryId: targetCatId,
              categoryName: targetCatName,
              subCategory: targetSub,
            };
          }
          return cv;
        });
      }

      const hasStaleRootCategory =
        OLD_CATEGORY_RE.test(String(ath.categoryName || '')) ||
        OLD_CATEGORY_RE.test(String(ath.category || '')) ||
        (ath.categoryId && deletedIds.has(String(ath.categoryId)));

      const hasStaleRootSub =
        OLD_SUB_RE.test(String(ath.selectedSubcategory || '').trim()) ||
        OLD_SUB_RE.test(String(ath.subCategory || '').trim()) ||
        OLD_SUB_RE.test(String(ath.division || '').trim()) ||
        OLD_SUB_RE.test(String(ath.subDivision || '').trim()) ||
        OLD_SUB_RE.test(String(ath.belt || '').trim());

      if (hasStaleRootCategory || hasStaleRootSub) {
        athChanged = true;
        ath.categoryId = targetCatId;
        ath.categoryName = targetCatName;
        if (ath.category !== undefined) ath.category = targetCatName;
        ath.subCategory = targetSub;
        ath.selectedSubcategory = targetSub;
        if (typeof ath.set === 'function') {
          ath.set('selectedSubcategory', targetSub, { strict: false });
        }
        ath.division = targetSub;
        ath.subDivision = targetSub;
        ath.belt = targetSub;
      }

      if (!athChanged) {
        console.log('  [SKIP] Already aligned with target category/division ("SINGLE NUNCHUCKS (MALE)" / "Over 40").');
        continue;
      }

      console.log('  AFTER categories:', JSON.stringify(ath.categories || []));
      console.log('  AFTER selectedCategories:', JSON.stringify(ath.selectedCategories || []));
      if (Array.isArray(ath.categoryVideos) && ath.categoryVideos.length > 0) {
        console.log('  AFTER categoryVideos:', JSON.stringify(ath.categoryVideos));
      }
      console.log('  AFTER root:', {
        categoryId: ath.categoryId,
        categoryName: ath.categoryName,
        subCategory: ath.subCategory,
        selectedSubcategory: ath.selectedSubcategory,
        division: ath.division,
        subDivision: ath.subDivision,
        belt: ath.belt,
        videoUrl: ath.videoUrl,
        videoProvider: ath.videoProvider,
        youtubeId: ath.youtubeId,
        videoStatus: ath.videoStatus,
      });

      regModified = true;
      updatedAthletesCount += 1;
    }

    if (regModified) {
      if (isDryRun) {
        console.log(`\n  [DRY RUN] Would save Registration ${regIdStr}.`);
      } else {
        reg.markModified('athletes');
        await reg.save();
        // Ensure nested subdocument fields (including legacy strict:false fields) are persisted atomically
        const plainAthletes = reg.athletes.map((a) =>
          typeof a.toObject === 'function' ? a.toObject() : a
        );
        await Registration.collection.updateOne(
          { _id: reg._id },
          { $set: { athletes: plainAthletes } }
        );
        updatedRegsCount += 1;
        console.log(`\n  [SAVED] Registration ${regIdStr} updated in MongoDB.`);
      }
    }
  }

  console.log('\n--- Migration Summary ---');
  console.log(`Mode: ${isDryRun ? 'DRY RUN (no changes written)' : 'LIVE'}`);
  console.log(`Athletes updated: ${updatedAthletesCount}`);
  console.log(`Registrations saved: ${updatedRegsCount}`);

  if (!isDryRun && updatedRegsCount > 0) {
    console.log('\n--- Post-Migration Verification Read ---');
    const verifiedRegs = await Registration.find({
      'athletes.name': ATHLETE_NAME_RE,
    }).lean();
    for (const vr of verifiedRegs) {
      const aths = (vr.athletes || []).filter((a) => ATHLETE_NAME_RE.test(String(a?.name || '')));
      for (const va of aths) {
        console.log(`Verified ${va.name} in ${vr.teamName || vr._id}:`, {
          categoryId: va.categoryId,
          categoryName: va.categoryName,
          subCategory: va.subCategory,
          selectedSubcategory: va.selectedSubcategory,
          division: va.division,
          categories: va.categories,
          selectedCategories: va.selectedCategories,
          videoUrl: va.videoUrl,
          videoStatus: va.videoStatus,
        });
      }
    }
  }

  await mongoose.disconnect();
}

runMigration().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});

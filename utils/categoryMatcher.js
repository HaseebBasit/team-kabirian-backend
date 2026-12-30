const cleanStr = (val) =>
  String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const extractIdStr = (val) => {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'object') {
    if (val._id) return extractIdStr(val._id);
    if (val.categoryId) return extractIdStr(val.categoryId);
    if (val.id && typeof val.id === 'string') return val.id.trim();
    if (typeof val.toString === 'function') {
      const s = val.toString();
      if (s !== '[object Object]') return s;
    }
  }
  return String(val);
};

const isHexObjectId = (val) => /^[0-9a-f]{24}$/i.test(String(val || '').trim());

/**
 * Matches an athlete against a specific category strictly by exact categoryId first,
 * falling back to exact normalized categoryName only when no categoryId is present.
 * Returns the matched category entry (or athlete root object for legacy records), or null.
 */
function findMatchedAthleteCategory(ath, catIdStr, catName, totalCategoriesCount) {
  if (!ath) return null;

  const targetId = String(catIdStr || '').trim().toLowerCase();
  const targetName = cleanStr(catName);

  const rawCats = Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > 0
    ? ath.selectedCategories
    : Array.isArray(ath.categories) && ath.categories.length > 0
    ? ath.categories
    : ath.category || ath.categoryId
    ? [ath.category || ath.categoryId]
    : [];

  if (rawCats.length > 0) {
    const matched = rawCats.find((c) => {
      if (typeof c === 'object' && c !== null) {
        const cid = extractIdStr(c).trim().toLowerCase();
        if (targetId && cid) {
          return cid === targetId;
        }
        const cname = cleanStr(c.categoryName || c.name || c.title || '');
        return Boolean(targetName && cname && cname === targetName);
      }
      const rawStr = String(c || '').trim().toLowerCase();
      if (targetId && isHexObjectId(rawStr)) {
        return rawStr === targetId;
      }
      return Boolean(targetName && cleanStr(c) === targetName);
    });
    return matched || null;
  }

  const pCatId = String(ath.categoryId || ath.category_id || ath.catId || '').trim().toLowerCase();
  if (targetId && pCatId) {
    return pCatId === targetId ? ath : null;
  }

  const pCatName = cleanStr(ath.categoryName || ath.category || ath.catName);
  if (targetName && pCatName) {
    return pCatName === targetName ? ath : null;
  }

  if (totalCategoriesCount === 1 && !pCatId && !pCatName) {
    return ath;
  }

  return null;
}

/**
 * Extracts normalized subcategory key for an athlete within a matched category item.
 */
function getMatchedSubcategoryKey(ath, matchedCatItem) {
  const rawSub =
    (matchedCatItem &&
      typeof matchedCatItem === 'object' &&
      (matchedCatItem.subCategory ||
        matchedCatItem.selectedSubcategory ||
        matchedCatItem.division ||
        matchedCatItem.subDivision)) ||
    ath.subCategory ||
    ath.selectedSubcategory ||
    ath.division ||
    ath.subDivision ||
    ath.belt ||
    'white';

  return cleanStr(rawSub);
}

/**
 * Matches an athlete inside reg.athletes by athleteId, athleteIndex, or athleteName.
 */
function findTargetAthlete(athletes, { athleteId, athleteIndex, athleteName } = {}) {
  if (!Array.isArray(athletes) || athletes.length === 0) {
    return { athlete: null, athleteIndex: -1 };
  }

  // Priority 1: Match by Athlete _id
  if (athleteId) {
    const idx = athletes.findIndex((a) => a._id && String(a._id) === String(athleteId));
    if (idx !== -1) {
      return { athlete: athletes[idx], athleteIndex: idx };
    }
  }

  // Priority 2: Match by Array Index
  if (athleteIndex !== undefined && athleteIndex !== null && athleteIndex !== '') {
    const numIdx = Number(athleteIndex);
    if (!isNaN(numIdx) && numIdx >= 0 && athletes[numIdx]) {
      return { athlete: athletes[numIdx], athleteIndex: numIdx };
    }
  }

  // Priority 3: Match by Athlete Name
  if (athleteName) {
    const cleanTargetName = String(athleteName).trim().toLowerCase();
    const idx = athletes.findIndex(
      (a) => a.name && a.name.trim().toLowerCase() === cleanTargetName
    );
    if (idx !== -1) {
      return { athlete: athletes[idx], athleteIndex: idx };
    }
  }

  return { athlete: null, athleteIndex: -1 };
}

function getCategoryEntryMeta(item, ath, categoryNameMap = {}) {
  if (typeof item === 'object' && item !== null) {
    const id = extractIdStr(item);
    const rawName = item.categoryName || item.name || item.title || '';
    const name =
      rawName && !isHexObjectId(rawName)
        ? String(rawName).trim()
        : (id && categoryNameMap[id]) || String(rawName || '').trim();
    const sub = String(
      item.subCategory ||
        item.selectedSubcategory ||
        item.division ||
        item.subDivision ||
        ath?.subCategory ||
        ath?.division ||
        ''
    ).trim();
    return { id, name, sub };
  }
  const rawStr = String(item || '').trim();
  const isId = isHexObjectId(rawStr);
  return {
    id: isId ? rawStr : '',
    name: isId ? (categoryNameMap[rawStr] || '') : rawStr,
    sub: String(ath?.subCategory || ath?.division || '').trim(),
  };
}

/**
 * Resolves the specific category slot inside an athlete's categories/selectedCategories array.
 */
function findTargetAthleteCategory(
  ath,
  { categoryId, categoryIndex, categoryName, subCategory, division, categoryNameMap = {} } = {}
) {
  if (!ath) return null;

  const hasSelected = Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > 0;
  const hasCats = Array.isArray(ath.categories) && ath.categories.length > 0;
  const primaryList = hasSelected ? ath.selectedCategories : hasCats ? ath.categories : [];

  if (primaryList.length === 0) {
    return {
      isLegacySingle: true,
      catIndex: 0,
      totalCategories: 1,
      catEntry: null,
      categoryId: String(categoryId || ath.categoryId || '').trim(),
      categoryName: String(categoryName || ath.categoryName || ath.subCategory || '').trim(),
      subCategory: String(subCategory || division || ath.subCategory || ath.division || ath.belt || '').trim(),
    };
  }

  const targetId = String(categoryId || '').trim().toLowerCase();
  const targetName = cleanStr(categoryName);
  const targetSub = cleanStr(subCategory || division);
  const hasExplicitIndex = categoryIndex !== undefined && categoryIndex !== null && categoryIndex !== '';

  const doesMetaMatch = (meta) => {
    if (targetId && meta.id && meta.id.toLowerCase() === targetId) return true;
    if (targetName && meta.name && cleanStr(meta.name) === targetName) return true;
    return false;
  };

  let matchedIdx = -1;

  // 1. Explicit categoryIndex (validated against categoryId/categoryName if also supplied)
  if (hasExplicitIndex) {
    const idxNum = Number(categoryIndex);
    if (!isNaN(idxNum) && idxNum >= 0 && idxNum < primaryList.length) {
      const meta = getCategoryEntryMeta(primaryList[idxNum], ath, categoryNameMap);
      if ((!targetId && !targetName) || doesMetaMatch(meta)) {
        matchedIdx = idxNum;
      }
    }
  }

  // 2. Match by categoryId
  if (matchedIdx === -1 && targetId) {
    const matches = [];
    primaryList.forEach((item, idx) => {
      const meta = getCategoryEntryMeta(item, ath, categoryNameMap);
      if (meta.id && meta.id.toLowerCase() === targetId) {
        matches.push({ idx, meta });
      }
    });
    if (matches.length === 1) {
      matchedIdx = matches[0].idx;
    } else if (matches.length > 1) {
      const subMatched = targetSub
        ? matches.find((m) => cleanStr(m.meta.sub) === targetSub)
        : null;
      matchedIdx = (subMatched || matches[0]).idx;
    }
  }

  // 3. Match by normalized categoryName
  if (matchedIdx === -1 && targetName) {
    const matches = [];
    primaryList.forEach((item, idx) => {
      const meta = getCategoryEntryMeta(item, ath, categoryNameMap);
      if (meta.name && cleanStr(meta.name) === targetName) {
        matches.push({ idx, meta });
      }
    });
    if (matches.length === 1) {
      matchedIdx = matches[0].idx;
    } else if (matches.length > 1) {
      const subMatched = targetSub
        ? matches.find((m) => cleanStr(m.meta.sub) === targetSub)
        : null;
      matchedIdx = (subMatched || matches[0]).idx;
    }
  }

  // 4. Backward compatibility fallback when caller didn't specify a category or athlete only has 1 category
  if (matchedIdx === -1) {
    if (!hasExplicitIndex && !targetId && !targetName) {
      matchedIdx = 0;
    } else if (primaryList.length === 1 && !targetId && !targetName) {
      matchedIdx = 0;
    } else {
      return null;
    }
  }

  const matchedItem = primaryList[matchedIdx];
  const meta = getCategoryEntryMeta(matchedItem, ath, categoryNameMap);

  return {
    isLegacySingle: false,
    catIndex: matchedIdx,
    totalCategories: primaryList.length,
    catEntry: matchedItem,
    categoryId: meta.id || String(categoryId || '').trim(),
    categoryName: meta.name || String(categoryName || ath.categoryName || '').trim(),
    subCategory: meta.sub || String(subCategory || division || ath.subCategory || '').trim(),
  };
}

/**
 * Applies video metadata to the specific matched category slot on an athlete,
 * keeping root-level athlete video fields synced ONLY for index 0 or single-category records.
 */
function applyVideoToAthleteCategory(
  ath,
  catTarget,
  { videoUrl, videoProvider, youtubeId, submittedAt = new Date() }
) {
  const now = submittedAt instanceof Date ? submittedAt : new Date(submittedAt);
  const videoFields = {
    videoUrl,
    videoProvider: videoProvider || null,
    youtubeId: youtubeId || null,
    videoStatus: 'submitted',
    submittedAt: now,
  };

  const buildUpdatedEntry = (existingEntry) => {
    if (typeof existingEntry === 'object' && existingEntry !== null) {
      const plain =
        typeof existingEntry.toObject === 'function' ? existingEntry.toObject() : { ...existingEntry };
      return {
        ...plain,
        categoryId: plain.categoryId || plain._id || plain.id || catTarget.categoryId || undefined,
        categoryName: plain.categoryName || plain.name || catTarget.categoryName || '',
        name: plain.name || plain.categoryName || catTarget.categoryName || '',
        subCategory: plain.subCategory || plain.division || catTarget.subCategory || 'Standard Open',
        ...videoFields,
      };
    }
    return {
      categoryId: String(existingEntry || catTarget.categoryId || ''),
      _id: String(existingEntry || catTarget.categoryId || ''),
      categoryName: catTarget.categoryName || '',
      name: catTarget.categoryName || '',
      subCategory: catTarget.subCategory || ath.subCategory || 'Standard Open',
      division: catTarget.subCategory || ath.division || 'Standard Open',
      ...videoFields,
    };
  };

  if (!catTarget.isLegacySingle && catTarget.catIndex >= 0) {
    const idx = catTarget.catIndex;

    if (Array.isArray(ath.categories) && ath.categories.length > idx) {
      ath.categories[idx] = buildUpdatedEntry(ath.categories[idx]);
    } else if (Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > idx) {
      ath.categories = ath.selectedCategories.map((entry, i) =>
        i === idx ? buildUpdatedEntry(entry) : entry
      );
    }

    if (Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > idx) {
      ath.selectedCategories[idx] = buildUpdatedEntry(ath.selectedCategories[idx]);
    } else if (Array.isArray(ath.categories) && ath.categories.length > idx) {
      ath.selectedCategories = ath.categories.map((entry, i) =>
        i === idx ? buildUpdatedEntry(entry) : entry
      );
    }
  }

  // Maintain categoryVideos array cleanly
  if (!Array.isArray(ath.categoryVideos)) {
    ath.categoryVideos = [];
  }
  const existingCvIdx = ath.categoryVideos.findIndex((cv) => {
    if (cv.categoryIndex !== undefined && cv.categoryIndex === catTarget.catIndex) return true;
    if (catTarget.categoryId && cv.categoryId && String(cv.categoryId) === String(catTarget.categoryId)) {
      return !catTarget.subCategory || !cv.subCategory || cleanStr(cv.subCategory) === cleanStr(catTarget.subCategory);
    }
    if (catTarget.categoryName && cv.categoryName && cleanStr(cv.categoryName) === cleanStr(catTarget.categoryName)) {
      return !catTarget.subCategory || !cv.subCategory || cleanStr(cv.subCategory) === cleanStr(catTarget.subCategory);
    }
    return false;
  });

  const cvRecord = {
    categoryId: catTarget.categoryId || null,
    categoryIndex: catTarget.catIndex,
    categoryName: catTarget.categoryName || '',
    subCategory: catTarget.subCategory || '',
    ...videoFields,
  };

  if (existingCvIdx !== -1) {
    ath.categoryVideos[existingCvIdx] = cvRecord;
  } else {
    ath.categoryVideos.push(cvRecord);
  }

  // Backward compatibility: sync root athlete fields ONLY for index 0 or single-category records
  const isPrimaryOrSingle =
    catTarget.isLegacySingle || catTarget.catIndex === 0 || catTarget.totalCategories <= 1;
  if (isPrimaryOrSingle) {
    ath.videoUrl = videoUrl;
    ath.videoProvider = videoProvider || null;
    ath.youtubeId = youtubeId || null;
    ath.submissionVideoUrl = videoUrl;
    ath.youtubeUrl = youtubeId ? videoUrl : '';
    ath.videoStatus = 'submitted';
    ath.submissionDate = now;
  }
}

const describeEntry = (entry) => {
  const isObject = typeof entry === 'object' && entry !== null;
  return {
    id: isObject ? extractIdStr(entry.categoryId || entry._id || entry.id) : String(entry || '').trim(),
    name: isObject ? cleanStr(entry.categoryName || entry.name || entry.title) : '',
    sub: isObject
      ? cleanStr(entry.subCategory || entry.selectedSubcategory || entry.division || entry.subDivision)
      : '',
  };
};

const isSameCategory = (a, b) => Boolean((a.id && b.id && a.id === b.id) || (a.name && b.name && a.name === b.name));

/**
 * The categoryVideos record of one category entry, or null.
 * An athlete can enter one category twice with different divisions. The division then has to match too,
 * so a video sent for one of those entries is never reported for the other.
 */
function findSlotVideoRecord(categoryVideos, entries, idx, categoryName = '') {
  const self = describeEntry(entries[idx]);
  if (!self.name) self.name = cleanStr(categoryName);
  const enteredOnce = entries.filter((entry) => isSameCategory(describeEntry(entry), self)).length <= 1;

  const videos = (Array.isArray(categoryVideos) ? categoryVideos : [])
    .filter((cv) => cv && (cv.videoUrl || cv.youtubeId))
    .map((cv) => ({ cv, about: describeEntry(cv) }));
  const isForSelf = ({ about }) => isSameCategory(about, self) && (enteredOnce || about.sub === self.sub);

  const found =
    videos.find(
      (v) =>
        v.cv.categoryIndex === idx &&
        ((!v.about.id && !v.about.name) || isForSelf(v) || (!v.about.sub && isSameCategory(v.about, self)))
    ) || videos.find(isForSelf);
  return found ? found.cv : null;
}

/**
 * Used when an athlete's category list is replaced: returns, for each new entry, the previous entry whose
 * video it keeps (or null). Same category + division wins; an entry whose division was changed keeps the
 * video of the entry it replaced. No previous entry is used twice, so a video is never copied.
 */
function matchPreviousEntries(newEntries, previousEntries) {
  const previous = previousEntries.map((entry) => ({ entry, about: describeEntry(entry), used: false }));
  const next = newEntries.map(describeEntry);
  const take = (match) => {
    if (match) match.used = true;
    return match || null;
  };
  const exact = next.map((n) =>
    take(previous.find((p) => !p.used && isSameCategory(p.about, n) && p.about.sub === n.sub))
  );
  return next.map((n, i) => {
    const match = exact[i] || take(previous.find((p) => !p.used && isSameCategory(p.about, n)));
    return match ? match.entry : null;
  });
}

/**
 * Sub-category / division used for the R2 folder of a video, by priority:
 * 1. the matched category entry (subCategory, division, selectedSubcategory, subDivision),
 * 2. athlete.selectedSubcategory,
 * 3. the request payload (subCategory, division),
 * 4. legacy single-category athletes only: athlete.subCategory / athlete.division.
 * Placeholders ('white' schema default, 'Standard Open' UI fallback) count as blank.
 */
function resolveSlotSubCategory(catEntry, ath, payload = {}) {
  const { normalizeSubCategoryLabel } = require('./videoStorageService');
  const entry = typeof catEntry === 'object' && catEntry !== null ? catEntry : null;
  const candidates = [
    entry?.subCategory,
    entry?.division,
    entry?.selectedSubcategory,
    entry?.subDivision,
    ath?.selectedSubcategory,
    payload.subCategory,
    payload.division,
    ...(entry ? [] : [ath?.subCategory, ath?.division]),
  ];
  for (const value of candidates) {
    const label = normalizeSubCategoryLabel(value);
    if (label) return label;
  }
  return '';
}

// Per-slot result fields written by admins (scoring, medals, pools).
const RESULT_SLOT_FIELDS = ['score', 'resultPosition', 'pool', 'resultNotes', 'isResultPublished'];

/**
 * Writes result fields (score, resultPosition, pool, resultNotes, isResultPublished) onto the
 * matched category slot of an athlete without touching sibling categories. Only keys present in
 * `patch` are written. String category entries (bare ids) are expanded into objects first.
 * Legacy single-category athletes (no categories array) keep the fields on the athlete itself.
 */
function applyResultToAthleteCategory(ath, catTarget, patch = {}) {
  const fields = {};
  RESULT_SLOT_FIELDS.forEach((key) => {
    if (patch[key] !== undefined) fields[key] = patch[key];
  });
  if (Object.keys(fields).length === 0) return;

  if (catTarget.isLegacySingle || catTarget.catIndex < 0) {
    Object.assign(ath, fields);
    return;
  }

  const idx = catTarget.catIndex;
  const patchEntry = (entry) => {
    if (typeof entry === 'object' && entry !== null) {
      const plain = typeof entry.toObject === 'function' ? entry.toObject() : { ...entry };
      return { ...plain, ...fields };
    }
    const id = String(entry || catTarget.categoryId || '');
    return {
      categoryId: id,
      _id: id,
      categoryName: catTarget.categoryName || '',
      name: catTarget.categoryName || '',
      subCategory: catTarget.subCategory || '',
      division: catTarget.subCategory || '',
      ...fields,
    };
  };

  ['categories', 'selectedCategories'].forEach((key) => {
    if (Array.isArray(ath[key]) && ath[key].length > idx) {
      ath[key][idx] = patchEntry(ath[key][idx]);
    }
  });

  if (Array.isArray(ath.categoryVideos)) {
    ath.categoryVideos.forEach((cv) => {
      if (cv && cv.categoryIndex === idx) {
        Object.keys(fields).forEach((key) => {
          if (typeof cv.set === 'function') cv.set(key, fields[key]);
          else cv[key] = fields[key];
        });
      }
    });
  }
}

/**
 * Removes result data a team head must not see yet: judge notes always, score and medal until the
 * slot's result is published. Mutates and returns a plain athlete object.
 */
function stripPrivateResultFields(ath) {
  if (!ath || typeof ath !== 'object') return ath;
  const scrub = (entry, extraKeys = []) => {
    if (!entry || typeof entry !== 'object') return entry;
    delete entry.resultNotes;
    if (!entry.isResultPublished) {
      ['resultPosition', 'score', ...extraKeys].forEach((key) => delete entry[key]);
    }
    return entry;
  };
  ['categories', 'selectedCategories', 'categoryVideos'].forEach((key) => {
    if (Array.isArray(ath[key])) ath[key] = ath[key].map((entry) => scrub(entry));
  });
  // Root-level copies written by the pre-2026-12 medal sync (medal/position/result).
  return scrub(ath, ['medal', 'position', 'result']);
}

module.exports = {
  cleanStr,
  RESULT_SLOT_FIELDS,
  applyResultToAthleteCategory,
  stripPrivateResultFields,
  resolveSlotSubCategory,
  extractIdStr,
  findMatchedAthleteCategory,
  getMatchedSubcategoryKey,
  findTargetAthlete,
  findTargetAthleteCategory,
  applyVideoToAthleteCategory,
  findSlotVideoRecord,
  matchPreviousEntries,
};

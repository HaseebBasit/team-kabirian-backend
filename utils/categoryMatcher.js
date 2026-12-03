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

module.exports = {
  cleanStr,
  extractIdStr,
  findMatchedAthleteCategory,
  getMatchedSubcategoryKey,
};

/**
 * Short in-memory cache for public results, which every visitor polls: Atlas is read once per key and period.
 * Call clearPublicCache() after any change that visitors should see at once.
 */
const CACHE_MS = 30 * 1000;
const MAX_KEYS = 50;
const entries = new Map(); // key -> { at, promise }

const fromPublicCache = (key, load) => {
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at <= CACHE_MS) return hit.promise;

  const entry = { at: Date.now(), promise: load() };
  entry.promise.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  if (entries.size >= MAX_KEYS) entries.clear();
  entries.set(key, entry);
  return entry.promise;
};

const clearPublicCache = () => entries.clear();

module.exports = { fromPublicCache, clearPublicCache };

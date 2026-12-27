// Read-through cache for registration documents.
//
// The registrations collection is several MB and is read by screens that poll every few seconds.
// Downloading it from Atlas each time exhausted the cluster's data-transfer allowance, after which
// Atlas throttled the connection and those endpoints hit Heroku's 30s limit.
//
// Every read still asks MongoDB which documents match and what version each one is (about 45 bytes
// per document), so results are never stale; only new or changed documents are downloaded.
const mongoose = require('mongoose');
const Registration = require('../models/Registration');

const { BSON } = mongoose.mongo;
const CHUNK_SIZE = 10;
const PARALLEL_CHUNKS = 8;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;

const cache = new Map(); // id -> { version, bson }
const inFlight = new Map(); // `${id}:${version}` -> Promise
let cachedBytes = 0;

const store = (id, version, bson) => {
  const previous = cache.get(id);
  if (previous) cachedBytes -= previous.bson.length;
  cache.delete(id); // re-insert so the Map stays ordered oldest first
  cache.set(id, { version, bson });
  cachedBytes += bson.length;
  for (const [oldId, old] of cache) {
    if (cachedBytes <= MAX_CACHE_BYTES || oldId === id) break;
    cache.delete(oldId);
    cachedBytes -= old.bson.length;
  }
};

// Resolves to Map(id -> bson) for the rows of one chunk that still exist.
const fetchChunk = async (rows) => {
  const versions = new Map(rows.map((r) => [String(r._id), r.version]));
  const docs = await Registration.collection.find({ _id: { $in: rows.map((r) => r._id) } }).toArray();
  const loaded = new Map();
  for (const doc of docs) {
    const id = String(doc._id);
    const bson = BSON.serialize(doc);
    store(id, versions.get(id), bson);
    loaded.set(id, bson);
  }
  return loaded;
};

/**
 * Equivalent of Registration.find(filter).sort(sort).populate(...populate).lean().
 * Returns fresh plain objects on every call, so callers may modify them.
 */
const findRegistrations = async (filter = {}, { sort, populate } = {}) => {
  const match = Registration.find().cast(Registration, { ...filter });
  const rows = await Registration.collection
    .aggregate([
      { $match: match },
      ...(sort ? [{ $sort: sort }] : []),
      { $project: { updatedAt: 1, hash: { $toHashedIndexKey: '$$ROOT' } } },
    ])
    .toArray();

  const found = new Map();
  const missing = [];
  const pending = new Set();
  for (const row of rows) {
    const id = String(row._id);
    // Hashed index keys ignore the decimals of numbers (8.2 and 8.7 match), so updatedAt is needed too.
    row.version = `${row.hash}:${row.updatedAt ? new Date(row.updatedAt).getTime() : ''}`;
    const hit = cache.get(id);
    if (hit && hit.version === row.version) found.set(id, hit.bson);
    else if (inFlight.has(`${id}:${row.version}`)) pending.add(inFlight.get(`${id}:${row.version}`));
    else missing.push(row);
  }

  // Register every chunk as in flight up front so concurrent requests share one download.
  const queue = [];
  for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
    const chunk = missing.slice(i, i + CHUNK_SIZE);
    const keys = chunk.map((r) => `${r._id}:${r.version}`);
    let start;
    const gate = new Promise((resolve) => (start = resolve));
    const promise = gate
      .then(() => fetchChunk(chunk))
      .finally(() => keys.forEach((k) => inFlight.delete(k)));
    promise.catch(() => {}); // reported through Promise.all below
    keys.forEach((k) => inFlight.set(k, promise));
    pending.add(promise);
    queue.push({ start, promise });
  }
  const worker = async () => {
    while (queue.length) {
      const { start, promise } = queue.shift();
      start();
      await promise.catch(() => {});
    }
  };
  for (let i = 0; i < PARALLEL_CHUNKS; i += 1) worker();

  for (const loaded of await Promise.all(pending)) {
    loaded.forEach((bson, id) => found.set(id, bson));
  }

  const docs = rows
    .map((row) => found.get(String(row._id)))
    .filter(Boolean) // deleted between the two queries
    .map((bson) => BSON.deserialize(bson));

  if (populate && docs.length) {
    await Registration.populate(
      docs,
      populate.map(([path, select]) => ({ path, select, options: { lean: true } }))
    );
  }
  return docs;
};

module.exports = { findRegistrations };

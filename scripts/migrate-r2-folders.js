/**
 * One-time, idempotent move of existing Cloudflare R2 videos into
 * `{eventSlug}/{categorySlug}/{subCategorySlug}/{originalFilename}` folders.
 *
 *   node scripts/migrate-r2-folders.js --dry-run          # plan only: no R2 or MongoDB writes
 *   node scripts/migrate-r2-folders.js --limit=1          # live, first object only (smoke test)
 *   node scripts/migrate-r2-folders.js                    # live, everything
 *   --legacy-base=https://pub-xxx.r2.dev                  # also treat this public base as the
 *                                                           same bucket (comma-separate several)
 *
 * Per object, live mode does: copy old -> new (same bucket, metadata kept), verify the copy
 * (HEAD, same size), rewrite every reference in `registrations`, and only after all those
 * writes succeed delete the old object. Re-running is safe: finished objects are skipped,
 * and a run interrupted after the copy resumes from the existing copy.
 *
 * The old object is kept (and reported) if anything else still points to it: text that
 * embeds the URL, or a document in any other collection mentioning the key.
 *
 * Runs automatically on backend startup (server.js -> runR2FolderMigration) when the R2
 * keys are set. A Mongo lock (collection app_migrations) stops two dynos running it at once,
 * and once a full live run finishes cleanly it is marked complete, so later boots skip it.
 * The CLI ignores that marker (an explicit run always runs) but still takes the lock.
 *
 * Needs MONGODB_URI (or MONGO_URI). Live mode also needs R2_ENDPOINT, R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL. A dry run without R2 keys plans
 * from MongoDB alone; with them it also checks each object exists.
 */
const dns = require('dns');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const mongoose = require('mongoose');
const { CopyObjectCommand, HeadObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const Registration = require('../models/Registration');
// Events and categories are read through raw collections: loading models/Event.js
// registers an on-connect hook that drops an index, which a migration must not do.
const { getR2Config, getR2Client, buildR2FolderPath } = require('../utils/videoStorageService');
const { resolveSlotSubCategory } = require('../utils/categoryMatcher');

const MIGRATION_ID = 'r2-nested-folders-v1';
const LOCK_MS = 30 * 60 * 1000;

function parseCliArgs(args) {
  return {
    dryRun: args.includes('--dry-run'),
    limit: Number((args.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || Infinity,
    legacyBases: (args.find((a) => a.startsWith('--legacy-base=')) || '')
      .replace('--legacy-base=', '')
      .split(','),
  };
}

const HEX_ID = /^[a-f\d]{24}$/i;
const R2_HOST = /(^|\.)r2\.dev$|\.r2\.cloudflarestorage\.com$/i;

// ---------- helpers ----------

function resolveConnectUri(rawUri) {
  // Some networks cannot resolve mongodb+srv; expand it to a standard seed list instead.
  return new Promise((resolve) => {
    if (!rawUri.startsWith('mongodb+srv://')) return resolve(rawUri);
    let parsed;
    try {
      parsed = new URL(rawUri);
    } catch {
      return resolve(rawUri);
    }
    dns.resolveSrv(`_mongodb._tcp.${parsed.hostname}`, (err, records) => {
      if (err || !records?.length) return resolve(rawUri);
      dns.resolveTxt(parsed.hostname, (txtErr, txt) => {
        const params = new URLSearchParams(parsed.search);
        if (!txtErr && txt?.length) {
          new URLSearchParams(txt.flat().join('')).forEach((v, k) => {
            if (!params.has(k)) params.set(k, v);
          });
        }
        if (!params.has('ssl') && !params.has('tls')) params.set('tls', 'true');
        const hosts = records.map((r) => `${r.name}:${r.port}`).join(',');
        resolve(`mongodb://${parsed.username}:${parsed.password}@${hosts}${parsed.pathname}?${params}`);
      });
    });
  });
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && (v.constructor === Object || !v.constructor);

// Yields [dottedPath, stringValue] for every string inside a raw MongoDB document.
function* walkStrings(value, prefix = '') {
  if (typeof value === 'string') {
    yield [prefix, value];
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* walkStrings(value[i], prefix ? `${prefix}.${i}` : String(i));
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) yield* walkStrings(v, prefix ? `${prefix}.${k}` : k);
  }
}

const getAt = (doc, dotted) => dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);

const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

async function headObject(client, bucket, key) {
  try {
    const h = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return { size: Number(h.ContentLength || 0), contentType: h.ContentType || '' };
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return null;
    throw err;
  }
}

// ---------- runner ----------

/**
 * Moves existing R2 videos into nested folders. Reuses the open mongoose connection
 * (server startup) or opens and closes its own (CLI). Returns a stats object.
 */
async function runR2FolderMigration({
  dryRun = false,
  limit = Infinity,
  legacyBases = [],
  ignoreCompleted = false,
  log = console.log,
  logError = console.error,
} = {}) {
  const DRY_RUN = dryRun;
  const LIMIT = limit;
  const LEGACY_BASES = legacyBases.map((b) => String(b).trim().replace(/\/+$/, '')).filter(Boolean);
  const console = { log, error: logError }; // route all output through the given loggers

  const ownsConnection = mongoose.connection.readyState !== 1;
  try {
    if (ownsConnection) {
      const rawUri = process.env.MONGO_URI || process.env.MONGODB_URI;
      if (!rawUri) throw new Error('MONGODB_URI / MONGO_URI is not set.');
      await mongoose.connect(await resolveConnectUri(rawUri), { serverSelectionTimeoutMS: 15000 });
    }
    return await migrate({ DRY_RUN, LIMIT, LEGACY_BASES, ignoreCompleted, console });
  } finally {
    if (ownsConnection) await mongoose.disconnect();
  }
}

async function migrate({ DRY_RUN, LIMIT, LEGACY_BASES, ignoreCompleted, console }) {
  const db = mongoose.connection.db;
  const state = db.collection('app_migrations');

  // Live runs: skip when already completed, and hold a lock so two dynos never overlap.
  let lockHolder = null;
  if (!DRY_RUN) {
    const existing = await state.findOne({ _id: MIGRATION_ID });
    if (existing?.completedAt && !ignoreCompleted) {
      console.log(`Already completed on ${existing.completedAt.toISOString()}; nothing to do.`);
      return { skipped: 'completed' };
    }
    lockHolder = `${process.env.DYNO || 'local'}:${process.pid}:${Date.now()}`;
    const now = new Date();
    try {
      await state.updateOne(
        { _id: MIGRATION_ID, $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lt: now } }] },
        { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS), lockHolder } },
        { upsert: true }
      );
    } catch (err) {
      if (err?.code === 11000) {
        console.log('Another process is running this migration right now; skipping.');
        return { skipped: 'locked' };
      }
      throw err;
    }
  }

  let stats = null;
  try {
    stats = await migrateLocked({ DRY_RUN, LIMIT, LEGACY_BASES, console, db });
    return stats;
  } finally {
    if (lockHolder) {
      const clean =
        stats && stats.complete && !stats.failed && !stats.missing && !stats.conflicts && !stats.unmatchedBases;
      await state
        .updateOne(
          { _id: MIGRATION_ID, lockHolder },
          {
            $unset: { lockedUntil: '', lockHolder: '' },
            $set: { lastRunAt: new Date(), lastRun: stats || { aborted: true }, ...(clean ? { completedAt: new Date() } : {}) },
          }
        )
        .catch((err) => console.error(`Could not release the migration lock: ${err?.message || err}`));
    }
  }
}

async function migrateLocked({ DRY_RUN, LIMIT, LEGACY_BASES, console, db }) {
  let r2 = null;
  try {
    const config = getR2Config();
    r2 = { config, client: getR2Client(config) };
  } catch (err) {
    if (!DRY_RUN) throw err;
    console.log('R2 keys not set: planning from MongoDB only (object existence is not checked).\n');
  }

  const publicBase = r2?.config.publicUrl || (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const knownBases = [publicBase, ...LEGACY_BASES].filter(Boolean);

  const unknownBases = new Set(); // R2-looking URLs on a base we were not told belongs to this bucket
  // Returns { base, key } for a URL of this bucket, else null.
  const parseR2Url = (value) => {
    const str = String(value || '').trim();
    for (const base of knownBases) {
      if (str.startsWith(`${base}/`)) return { base, key: decodeURIComponent(str.slice(base.length + 1).split(/[?#]/)[0]) };
    }
    try {
      const u = new URL(str);
      if (/^https?:$/.test(u.protocol) && R2_HOST.test(u.hostname) && knownBases.length) unknownBases.add(u.origin);
    } catch {
      /* not a URL */
    }
    if (!knownBases.length) {
      try {
        const u = new URL(str);
        if (/^https?:$/.test(u.protocol) && R2_HOST.test(u.hostname)) {
          return { base: u.origin, key: decodeURIComponent(u.pathname.replace(/^\/+/, '')), unverifiedBase: !knownBases.length };
        }
      } catch {
        /* not a URL */
      }
    }
    return null;
  };

  console.log(`Mode: ${DRY_RUN ? 'DRY RUN (no changes written)' : 'LIVE'}${LIMIT !== Infinity ? `, limit ${LIMIT}` : ''}`);
  console.log(`Public base: ${publicBase || '(R2_PUBLIC_URL not set)'}${LEGACY_BASES.length ? `; legacy: ${LEGACY_BASES.join(', ')}` : ''}`);

  console.log(`Database: "${db.databaseName}"`);

  const regColl = Registration.collection;
  const [events, categories, regs] = await Promise.all([
    db.collection('events').find({}, { projection: { title: 1 } }).toArray(),
    db.collection('categories').find({}, { projection: { name: 1, title: 1 } }).toArray(),
    regColl.find({}).toArray(),
  ]);
  const eventTitle = new Map(events.map((e) => [String(e._id), e.title || '']));
  const categoryName = new Map(categories.map((c) => [String(c._id), c.name || c.title || '']));

  const nameOfEntry = (entry, ath) => {
    if (entry && typeof entry === 'object') {
      const raw = String(entry.categoryName || entry.name || entry.title || '').trim();
      if (raw && !HEX_ID.test(raw)) return raw;
      const id = String(entry.categoryId || entry._id || entry.id || raw || '');
      return categoryName.get(id) || String(ath?.categoryName || '').trim();
    }
    const str = String(entry || ath?.categoryId || '').trim();
    if (HEX_ID.test(str)) return categoryName.get(str) || String(ath?.categoryName || '').trim();
    return str || String(ath?.categoryName || '').trim();
  };

  // ---- 1. Collect every reference to an R2 object in registrations ----
  // objects: oldKey -> { oldKey, base, refs: [{regId, path, url, rank, folder}], blockers: [] }
  const objects = new Map();
  const getObj = (key, base) => {
    if (!objects.has(key)) objects.set(key, { oldKey: key, base, refs: [], blockers: [], folderVotes: new Map() });
    return objects.get(key);
  };

  for (const reg of regs) {
    const evName = (eventTitle.get(String(reg.eventId?._id || reg.eventId || '')) || reg.eventTitle || '').trim();
    for (const [p, value] of walkStrings(reg)) {
      const parsed = parseR2Url(value);
      if (!parsed) {
        // A URL embedded inside longer text cannot be rewritten safely.
        for (const base of knownBases) {
          if (value.includes(`${base}/`)) {
            const key = decodeURIComponent(value.split(`${base}/`)[1].split(/[\s"'<>?#)]/)[0]);
            getObj(key, base).blockers.push(`registrations ${reg._id} ${p} embeds the URL in text`);
          }
        }
        continue;
      }
      if (!parsed.key) continue;
      const obj = getObj(parsed.key, parsed.base);
      if (parsed.unverifiedBase) obj.unverifiedBase = true;

      // Work out which category slot this reference belongs to.
      let rank = 4;
      let entry = null;
      let ath = null;
      let m;
      if ((m = p.match(/^athletes\.(\d+)\.(selectedCategories|categories)\.(\d+)\.[^.]+$/))) {
        ath = reg.athletes[+m[1]];
        entry = ath[m[2]][+m[3]];
        rank = 1;
      } else if ((m = p.match(/^athletes\.(\d+)\.categoryVideos\.(\d+)\.[^.]+$/))) {
        ath = reg.athletes[+m[1]];
        entry = ath.categoryVideos[+m[2]];
        rank = 2;
      } else if ((m = p.match(/^athletes\.(\d+)\.[^.]+$/))) {
        ath = reg.athletes[+m[1]];
        rank = 3;
      }

      let folder = null;
      if (ath) {
        // Legacy single-category athletes have no list: fall back to root fields.
        const lists = [ath.selectedCategories, ath.categories].filter((l) => Array.isArray(l) && l.length);
        if (rank === 3 && lists.length) {
          const twin = lists[0].find((e) => e && typeof e === 'object' && Object.values(e).includes(value));
          if (twin) entry = twin;
        }
        const catName = rank === 3 && !entry ? nameOfEntry(lists.length ? lists[0][0] : null, ath) : nameOfEntry(entry, ath);
        const sub = resolveSlotSubCategory(rank === 3 && !entry && lists.length ? lists[0][0] : entry, ath);
        folder = buildR2FolderPath({ eventName: evName, categoryName: catName, subCategoryName: sub });
        obj.folderVotes.set(rank, (obj.folderVotes.get(rank) || new Set()).add(folder));
      }
      obj.refs.push({ regId: reg._id, path: p, url: value, rank, folder, athlete: ath?.name || '' });
    }
  }

  // ---- 2. Plan: one target key per object ----
  const plan = [];
  let alreadyDone = 0;
  const conflicts = [];
  for (const obj of objects.values()) {
    const bestRank = [1, 2, 3].find((r) => obj.folderVotes.has(r));
    if (!bestRank) {
      conflicts.push(`${obj.oldKey}: no athlete/category slot references it`);
      continue;
    }
    const folders = [...obj.folderVotes.get(bestRank)];
    if (folders.length > 1) {
      conflicts.push(`${obj.oldKey}: references disagree on folder (${folders.join(' | ')})`);
      continue;
    }
    obj.newKey = `${folders[0]}/${path.posix.basename(obj.oldKey)}`;
    if (obj.newKey === obj.oldKey) {
      alreadyDone++;
      continue;
    }
    plan.push(obj);
  }
  const targets = new Map();
  for (const obj of plan) {
    if (targets.has(obj.newKey)) conflicts.push(`${obj.oldKey} and ${targets.get(obj.newKey)} both map to ${obj.newKey}`);
    targets.set(obj.newKey, obj.oldKey);
  }
  const todo = plan.filter((o) => targets.get(o.newKey) === o.oldKey && !conflicts.some((c) => c.includes(o.newKey)));

  if (!todo.length) {
    console.log(
      `R2 objects referenced: ${objects.size}; already in place: ${alreadyDone}; nothing to move` +
        `${conflicts.length ? `; conflicts: ${conflicts.length}` : ''}.`
    );
    conflicts.forEach((c) => console.log(`  CONFLICT (skipped) ${c}`));
    if (unknownBases.size) console.log(`  NOT MATCHED bases: ${[...unknownBases].join(', ')}`);
    return {
      moved: 0, planned: 0, keptOld: 0, failed: 0, missing: 0,
      conflicts: conflicts.length, alreadyDone, unmatchedBases: unknownBases.size, complete: true,
    };
  }

  // ---- 3. Anything outside `registrations` that mentions an old key keeps that object alive ----
  const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((n) => n !== regColl.collectionName && !n.startsWith('system.'));
  for (const name of collections) {
    const cursor = db.collection(name).find({});
    for await (const doc of cursor) {
      const text = JSON.stringify(doc);
      for (const obj of todo) {
        if (text.includes(obj.oldKey)) obj.blockers.push(`${name} ${doc._id} mentions the key`);
      }
    }
  }

  console.log(`R2 objects referenced: ${objects.size}; already in place: ${alreadyDone}; to move: ${todo.length}; conflicts: ${conflicts.length}\n`);
  conflicts.forEach((c) => console.log(`  CONFLICT (skipped) ${c}`));
  if (unknownBases.size) {
    console.log(`  NOT MATCHED: R2 URLs on other bases were left alone: ${[...unknownBases].join(', ')}`);
    console.log('  If they are this same bucket, re-run with --legacy-base=<base>.\n');
  }
  if (conflicts.length) console.log('');

  // ---- 4. Execute ----
  const stats = { moved: 0, planned: 0, keptOld: 0, failed: 0, missing: 0 };
  let processed = 0;
  for (const obj of todo) {
    if (processed >= LIMIT) break;
    processed++;
    const regIds = [...new Set(obj.refs.map((r) => String(r.regId)))];
    const label = `${obj.oldKey}\n      -> ${obj.newKey}\n      (${obj.refs.length} reference(s) in ${regIds.length} registration(s))`;

    let oldHead = null;
    let newHead = null;
    if (r2) {
      oldHead = await headObject(r2.client, r2.config.bucketName, obj.oldKey);
      newHead = await headObject(r2.client, r2.config.bucketName, obj.newKey);
      if (!oldHead && !newHead) {
        console.log(`  MISSING in R2, skipped: ${label}`);
        stats.missing++;
        continue;
      }
    }

    if (DRY_RUN) {
      const size = oldHead ? ` [${(oldHead.size / 1048576).toFixed(1)} MB]` : '';
      console.log(`  PLAN${size} ${label}`);
      if (obj.unverifiedBase) console.log('      note: R2_PUBLIC_URL not set locally; base assumed from the URL');
      obj.blockers.forEach((b) => console.log(`      old object would be KEPT: ${b}`));
      stats.planned++;
      continue;
    }

    try {
      const bucket = r2.config.bucketName;
      if (newHead && oldHead && newHead.size !== oldHead.size) {
        throw new Error(`target already exists with a different size (${newHead.size} vs ${oldHead.size}); not overwriting`);
      }
      if (!newHead) {
        // Default MetadataDirective COPY keeps the original Content-Type (e.g. video/quicktime for .MOV).
        await r2.client.send(
          new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${encodeKey(obj.oldKey)}`, Key: obj.newKey })
        );
        newHead = await headObject(r2.client, bucket, obj.newKey);
      }
      if (!newHead || newHead.size <= 0 || (oldHead && newHead.size !== oldHead.size)) {
        throw new Error('copy could not be verified (missing or size mismatch)');
      }

      const newUrl = `${r2.config.publicUrl}/${obj.newKey}`;
      for (const regId of regIds) {
        const refs = obj.refs.filter((r) => String(r.regId) === regId);
        const filter = { _id: refs[0].regId };
        const $set = {};
        for (const ref of refs) {
          filter[ref.path] = ref.url; // only write if nothing changed since the scan
          $set[ref.path] = newUrl;
        }
        const result = await regColl.updateOne(filter, { $set });
        if (result.matchedCount !== 1) {
          throw new Error(`registration ${regId} changed during the migration; re-run the script`);
        }
        const fresh = await regColl.findOne({ _id: refs[0].regId });
        if (refs.some((r) => getAt(fresh, r.path) !== newUrl)) throw new Error(`registration ${regId} update not verified`);
      }

      if (obj.blockers.length) {
        console.log(`  MOVED (old object kept) ${label}`);
        obj.blockers.forEach((b) => console.log(`      kept because: ${b}`));
        stats.keptOld++;
      } else if (oldHead) {
        await r2.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: obj.oldKey }));
        console.log(`  MOVED ${label}`);
      } else {
        console.log(`  RESUMED (copy already existed, old already gone) ${label}`);
      }
      stats.moved++;
    } catch (err) {
      stats.failed++;
      console.error(`  FAILED (old object untouched) ${label}\n      ${err?.message || err}`);
    }
  }

  console.log(
    `\nDone. ${DRY_RUN ? `planned ${stats.planned}` : `moved ${stats.moved} (old kept for ${stats.keptOld})`}, ` +
      `missing ${stats.missing}, failed ${stats.failed}, conflicts ${conflicts.length}, already in place ${alreadyDone}.`
  );
  return {
    ...stats,
    conflicts: conflicts.length,
    alreadyDone,
    unmatchedBases: unknownBases.size,
    complete: processed === todo.length,
  };
}

module.exports = { runR2FolderMigration, MIGRATION_ID };

if (require.main === module) {
  runR2FolderMigration({ ...parseCliArgs(process.argv.slice(2)), ignoreCompleted: true })
    .then((stats) => {
      if (stats.failed || stats.missing) process.exitCode = 1;
    })
    .catch((err) => {
      console.error('Migration aborted:', err?.message || err);
      process.exitCode = 1;
    });
}

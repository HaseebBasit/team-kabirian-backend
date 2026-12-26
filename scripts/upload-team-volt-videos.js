/**
 * One-time script to upload the 3 local Team Volt Taekwondo `.mp4` videos directly
 * to Cloudflare R2 and link them to the athletes in MongoDB (no external notifications).
 *
 * Modes:
 *   1. Direct R2 SDK mode (used automatically when R2_ENDPOINT, R2_ACCESS_KEY_ID,
 *      R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL are all set in env).
 *   2. Live backend presigned upload mode (used automatically when local R2_* vars are
 *      missing and ADMIN_SECRET_KEY is present): authenticates via /auth/admin-login,
 *      requests /portal/videos/presign, PUTs the .mp4 straight to Cloudflare R2, and
 *      confirms via /portal/videos/confirm-upload (which runs HeadObjectCommand on R2
 *      and updates categories, selectedCategories, categoryVideos, and root fields).
 *
 * Usage:
 *   node scripts/upload-team-volt-videos.js --dry-run
 *   node scripts/upload-team-volt-videos.js
 *   node scripts/upload-team-volt-videos.js --force   # re-upload even if already submitted
 */
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '../.env') });

const mongoose = require('mongoose');
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const Event = require('../models/Event');
const Registration = require('../models/Registration');
const {
  getR2Config,
  getR2Client,
  buildR2FileKey,
  buildR2PublicUrl,
  headR2Object,
} = require('../utils/videoStorageService');
const {
  applyVideoToAthleteCategory,
  findTargetAthleteCategory,
  resolveSlotSubCategory,
} = require('../utils/categoryMatcher');

const isDryRun = process.argv.includes('--dry-run');
const isForce = process.argv.includes('--force');

const API_BASE = (
  process.env.API_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'https://team-kabirians-backend-9d66333bf7f0.herokuapp.com/api/v1'
).replace(/\/+$/, '');

const BATCH_TRANSACTION_ID = 'ADMIN-SEED-VOLT-20261227';

const VIDEO_MAP = [
  {
    fileName: 'Essa.mp4',
    athleteName: 'Essa',
    teamPattern: /^volt\s+taekwondo$/i,
  },
  {
    fileName: 'Farukh.mp4',
    athleteName: 'Farukh',
    teamPattern: /^volt\s+taekwondo$/i,
  },
  {
    fileName: 'Muhammad Saad.mp4',
    athleteName: 'Muhammad Saad',
    teamPattern: /^volt\s+taekwondo$/i,
  },
];

function resolveConnectUri(rawUri) {
  return new Promise((resolve) => {
    if (!rawUri || !rawUri.startsWith('mongodb+srv://')) return resolve(rawUri);
    try {
      const parsed = new URL(rawUri);
      dns.resolveSrv(`_mongodb._tcp.${parsed.hostname}`, (err, records) => {
        if (err || !Array.isArray(records) || records.length === 0) return resolve(rawUri);
        const hosts = records.map((r) => `${r.name}:${r.port}`).join(',');
        const params = new URLSearchParams(parsed.search);
        params.set('tls', 'true');
        if (!params.has('authSource')) params.set('authSource', 'admin');
        resolve(`mongodb://${parsed.username}:${parsed.password}@${hosts}${parsed.pathname}?${params.toString()}`);
      });
    } catch (e) {
      resolve(rawUri);
    }
  });
}

function hasDirectR2Env() {
  return [
    'R2_ENDPOINT',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'R2_PUBLIC_URL',
  ].every((k) => Boolean((process.env[k] || '').trim()));
}

function findVideoFile(fileName) {
  const candidates = [
    path.resolve(__dirname, '../../', fileName),
    path.resolve(__dirname, '../', fileName),
    path.resolve(process.cwd(), fileName),
    path.resolve(process.cwd(), '../', fileName),
  ];
  for (const fullPath of candidates) {
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return fullPath;
    }
  }
  throw new Error(`Could not locate "${fileName}". Checked:\n  - ${candidates.join('\n  - ')}`);
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`Non-JSON response (${res.status}) from ${url}: ${text.slice(0, 300)}`);
  }
  if (!res.ok || json?.success === false) {
    throw new Error(`HTTP ${res.status} from ${url}: ${json?.message || text.slice(0, 300)}`);
  }
  return json;
}

async function getAdminJwt() {
  const secretKey = String(process.env.ADMIN_SECRET_KEY || '').trim().replace(/^["']|["']$/g, '');
  if (!secretKey) {
    throw new Error('ADMIN_SECRET_KEY is not set in backend-cloned/.env (needed for presigned API upload mode).');
  }
  const data = await fetchJson(`${API_BASE}/auth/admin-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secretKey }),
  });
  if (!data?.token) {
    throw new Error('Admin login succeeded but returned no JWT token.');
  }
  return data.token;
}

async function verifyPublicUrl(publicUrl) {
  try {
    const res = await fetch(publicUrl, { method: 'HEAD' });
    return {
      ok: res.ok,
      status: res.status,
      contentLength: Number(res.headers.get('content-length') || 0),
      contentType: res.headers.get('content-type') || '',
    };
  } catch (err) {
    return { ok: false, status: 0, contentLength: 0, contentType: '', error: err.message };
  }
}

async function uploadViaDirectR2({ filePath, fileName, event, reg, ath, athIdx, catEntry, catIdx }) {
  const config = getR2Config();
  const s3Client = getR2Client(config);
  const stat = fs.statSync(filePath);
  const categoryName = String(catEntry.categoryName || catEntry.name || ath.categoryName || '').trim();
  const subCategoryName = resolveSlotSubCategory(catEntry, ath, {});
  const fileKey = buildR2FileKey({
    originalName: fileName,
    eventName: event.title,
    categoryName,
    subCategoryName,
    athleteName: ath.name,
  });

  const bodyStream = fs.createReadStream(filePath);
  await s3Client.send(
    new PutObjectCommand({
      Bucket: config.bucketName,
      Key: fileKey,
      Body: bodyStream,
      ContentLength: stat.size,
      ContentType: 'video/mp4',
    })
  );

  const head = await headR2Object(fileKey);
  if (!head || head.contentLength <= 0) {
    throw new Error(`HeadObject verification failed for R2 key: ${fileKey}`);
  }

  const videoUrl = buildR2PublicUrl(fileKey, config);
  const catTarget = findTargetAthleteCategory(ath, {
    categoryId: catEntry.categoryId || catEntry._id || catEntry.id,
    categoryIndex: catIdx,
    categoryName,
    subCategory: subCategoryName,
  });
  if (!catTarget) {
    throw new Error(`Could not resolve category slot index ${catIdx} for ${ath.name}`);
  }

  const submittedAt = new Date();
  applyVideoToAthleteCategory(ath, catTarget, {
    videoUrl,
    videoProvider: 'cloudflare_r2',
    youtubeId: null,
    submittedAt,
  });
  reg.markModified('athletes');
  await reg.save();

  return { fileKey, videoUrl, contentLength: head.contentLength };
}

async function uploadViaPresignedApi({ token, filePath, fileName, regId, ath, athIdx, catEntry, catIdx }) {
  const stat = fs.statSync(filePath);
  const categoryName = String(catEntry.categoryName || catEntry.name || ath.categoryName || '').trim();
  const subCategory = resolveSlotSubCategory(catEntry, ath, {});

  const presign = await fetchJson(`${API_BASE}/portal/videos/presign`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      registrationId: regId,
      athleteId: ath._id ? String(ath._id) : undefined,
      athleteIndex: athIdx,
      athleteName: ath.name,
      categoryId: catEntry.categoryId || catEntry._id || catEntry.id || undefined,
      categoryIndex: catIdx,
      categoryName,
      subCategory,
      division: subCategory,
      fileName,
      fileType: 'video/mp4',
      fileSize: stat.size,
    }),
  });

  const fileBuffer = fs.readFileSync(filePath);
  const putRes = await fetch(presign.uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': presign.contentType || 'video/mp4',
      'Content-Length': String(fileBuffer.length),
    },
    body: fileBuffer,
  });
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '');
    throw new Error(`R2 direct PUT failed (${putRes.status}): ${errText.slice(0, 300)}`);
  }

  const confirm = await fetchJson(`${API_BASE}/portal/videos/confirm-upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      registrationId: regId,
      uploadToken: presign.uploadToken,
    }),
  });

  return {
    fileKey: presign.fileKey,
    videoUrl: confirm.data?.videoUrl || presign.publicUrl,
    contentLength: Number(confirm.data?.fileSize || stat.size),
  };
}

async function run() {
  const useDirectR2 = hasDirectR2Env();
  const modeLabel = useDirectR2 ? 'DIRECT R2 SDK' : 'LIVE BACKEND PRESIGNED UPLOAD (R2)';
  console.log(`=== Team Volt Video Upload ===`);
  console.log(`Mode: ${modeLabel}${isDryRun ? ' [DRY RUN]' : ''}`);
  if (!useDirectR2) {
    console.log(`Local R2_* vars not set; using presigned endpoint: ${API_BASE}`);
  }

  const rawUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!rawUri) throw new Error('MONGODB_URI / MONGO_URI missing in backend-cloned/.env');

  const connectUri = await resolveConnectUri(rawUri);
  await mongoose.connect(connectUri, { serverSelectionTimeoutMS: 15000 });
  console.log(`Connected to MongoDB: ${mongoose.connection.name}`);

  const event =
    (await Event.findOne({ title: /4th\s+online\s+international/i, status: 'live' }).lean()) ||
    (await Event.findOne({ status: 'live' }).sort({ eventDate: -1 }).lean());
  if (!event) throw new Error('No live event found.');
  console.log(`Event: "${event.title}" (${event._id})\n`);

  // Prefer our seeded approved batch; fall back to any approved Volt Taekwondo batch
  let reg = await Registration.findOne({
    eventId: event._id,
    transactionId: BATCH_TRANSACTION_ID,
  });
  if (!reg) {
    reg = await Registration.findOne({
      eventId: event._id,
      teamName: /^volt\s+taekwondo$/i,
      registrationStatus: 'approved',
      'athletes.name': { $in: VIDEO_MAP.map((m) => m.athleteName) },
    });
  }
  if (!reg) throw new Error('Could not find approved Volt Taekwondo registration with target athletes.');
  console.log(`Registration Batch: ${reg._id} (${reg.teamName}, status: ${reg.registrationStatus}, athletes: ${reg.athletes.length})\n`);

  const token = !isDryRun && !useDirectR2 ? await getAdminJwt() : null;
  if (token) console.log('Authenticated with live backend admin session.\n');

  const summary = [];

  for (const item of VIDEO_MAP) {
    const filePath = findVideoFile(item.fileName);
    const stat = fs.statSync(filePath);
    const athIdx = reg.athletes.findIndex(
      (a) => String(a?.name || '').trim().toLowerCase() === item.athleteName.toLowerCase()
    );
    if (athIdx === -1) {
      throw new Error(`Athlete "${item.athleteName}" not found in registration ${reg._id}.`);
    }
    const ath = reg.athletes[athIdx];
    const slots = Array.isArray(ath.selectedCategories) && ath.selectedCategories.length > 0
      ? ath.selectedCategories
      : Array.isArray(ath.categories)
      ? ath.categories
      : [];

    if (slots.length === 0) {
      throw new Error(`Athlete "${ath.name}" has no category slots.`);
    }

    console.log(`--- ${ath.name} (${item.fileName}, ${(stat.size / (1024 * 1024)).toFixed(2)} MB, ${slots.length} slot(s)) ---`);

    for (let catIdx = 0; catIdx < slots.length; catIdx++) {
      const catEntry = slots[catIdx];
      const catName = String(catEntry.categoryName || catEntry.name || ath.categoryName || '').trim();
      const subName = resolveSlotSubCategory(catEntry, ath, {});
      const previewKey = buildR2FileKey({
        originalName: item.fileName,
        eventName: event.title,
        categoryName: catName,
        subCategoryName: subName,
        athleteName: ath.name,
      });

      const alreadyUploaded =
        !isForce &&
        catEntry.videoStatus === 'submitted' &&
        typeof catEntry.videoUrl === 'string' &&
        catEntry.videoUrl.trim().length > 0;

      if (alreadyUploaded) {
        console.log(`  [SKIP] Slot [${catIdx}] ${catName} / ${subName} already submitted: ${catEntry.videoUrl}`);
        const headCheck = isDryRun ? { ok: true, status: 0, contentLength: stat.size } : await verifyPublicUrl(catEntry.videoUrl);
        summary.push({
          athlete: ath.name,
          category: `${catName} (${subName})`,
          fileKey: '(existing)',
          videoUrl: catEntry.videoUrl,
          sizeMB: (stat.size / (1024 * 1024)).toFixed(2),
          httpStatus: headCheck.status || 'skip',
          action: 'SKIPPED',
        });
        continue;
      }

      if (isDryRun) {
        console.log(`  [DRY RUN] Slot [${catIdx}] ${catName} / ${subName} -> ${previewKey}`);
        summary.push({
          athlete: ath.name,
          category: `${catName} (${subName})`,
          fileKey: previewKey,
          videoUrl: `<R2_PUBLIC_URL>/${previewKey}`,
          sizeMB: (stat.size / (1024 * 1024)).toFixed(2),
          httpStatus: 'dry-run',
          action: 'PLANNED',
        });
        continue;
      }

      console.log(`  [UPLOADING] Slot [${catIdx}] ${catName} / ${subName} ...`);
      const uploaded = useDirectR2
        ? await uploadViaDirectR2({
            filePath,
            fileName: item.fileName,
            event,
            reg,
            ath,
            athIdx,
            catEntry,
            catIdx,
          })
        : await uploadViaPresignedApi({
            token,
            filePath,
            fileName: item.fileName,
            regId: String(reg._id),
            ath,
            athIdx,
            catEntry,
            catIdx,
          });

      const headCheck = await verifyPublicUrl(uploaded.videoUrl);
      console.log(
        `  [DONE] Key: ${uploaded.fileKey}\n         URL: ${uploaded.videoUrl}\n         Size: ${uploaded.contentLength} bytes | Public HEAD: ${headCheck.status} (${headCheck.contentLength} bytes)`
      );

      if (uploaded.contentLength <= 0 || !headCheck.ok) {
        throw new Error(
          `Verification failed for ${ath.name} (${catName}): R2 size=${uploaded.contentLength}, HEAD status=${headCheck.status}`
        );
      }

      summary.push({
        athlete: ath.name,
        category: `${catName} (${subName})`,
        fileKey: uploaded.fileKey,
        videoUrl: uploaded.videoUrl,
        sizeMB: (uploaded.contentLength / (1024 * 1024)).toFixed(2),
        httpStatus: headCheck.status,
        action: 'UPLOADED',
      });
    }
  }

  console.log('\n=== SUMMARY ===');
  console.table(summary.map((s) => ({
    Athlete: s.athlete,
    Category: s.category,
    SizeMB: s.sizeMB,
    HTTP: s.httpStatus,
    Action: s.action,
    R2Key: s.fileKey,
  })));
  console.log('\n=== PLAYABLE R2 URLS ===');
  for (const s of summary) {
    console.log(`- ${s.athlete} | ${s.category}\n  ${s.videoUrl}`);
  }
  console.log('\nExternal notifications sent: 0');

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('\nUpload script failed:', err);
  process.exit(1);
});

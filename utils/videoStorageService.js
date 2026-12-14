const fs = require('fs');
const path = require('path');
const { S3Client, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const cloudinary = require('../config/cloudinary');
const { uploadVideoToYouTube, extractYouTubeId } = require('./youtubeService');

const DEFAULT_R2_TIMEOUT_MS = 180000; // 3 minutes so fallbacks still fit inside the 5-minute route window

/**
 * Converts a label into a clean, URL-safe lowercase folder/file slug.
 */
function slugifySegment(value, fallback) {
  if (!value || typeof value !== 'string') return fallback;
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug || fallback;
}

/**
 * Reads and validates the Cloudflare R2 settings from the environment.
 */
function getR2Config() {
  const config = {
    endpoint: (process.env.R2_ENDPOINT || '').trim(),
    accessKeyId: (process.env.R2_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || '').trim(),
    bucketName: (process.env.R2_BUCKET_NAME || '').trim(),
    publicUrl: (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, ''),
  };
  if (!config.endpoint || !config.accessKeyId || !config.secretAccessKey || !config.bucketName || !config.publicUrl) {
    throw new Error(
      'Cloudflare R2 credentials missing in environment variables (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL).'
    );
  }
  return config;
}

let cachedR2Client = null;
let cachedR2ClientKey = '';

/**
 * Shared S3 client for Cloudflare R2. Checksums are only added when an operation
 * requires them: the SDK's default CRC32 checksum parameters would otherwise be
 * baked into presigned URLs and make plain browser PUT uploads fail.
 */
function getR2Client(config = getR2Config()) {
  const key = `${config.endpoint}|${config.accessKeyId}|${config.secretAccessKey}`;
  if (!cachedR2Client || cachedR2ClientKey !== key) {
    cachedR2Client = new S3Client({
      region: 'auto',
      endpoint: config.endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    cachedR2ClientKey = key;
  }
  return cachedR2Client;
}

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.avi', '.wmv', '.mkv', '.webm', '.m4v', '.3gp', '.flv']);

/**
 * Builds the R2 object key: `${eventSlug}/${categorySlug}/${athleteSlug}-${Date.now()}${ext}`.
 */
// Values the app writes as stand-ins when no real division exists (schema default
// 'white', UI fallback 'Standard Open'); they must not become R2 folders.
const PLACEHOLDER_SUBCATEGORIES = new Set(['white', 'standard open', 'standard', 'undefined', 'null']);

/**
 * Returns a real sub-category / division label, or '' for blanks and placeholders.
 */
function normalizeSubCategoryLabel(value) {
  const label = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  return label && !PLACEHOLDER_SUBCATEGORIES.has(label.toLowerCase()) ? label : '';
}

/**
 * Folder for a video: `${eventSlug}/${categorySlug}/${subCategorySlug}`, omitting the
 * sub-category segment when there is none (never produces `//`).
 */
function buildR2FolderPath({ eventName, categoryName, subCategoryName }) {
  const eventSlug = slugifySegment(eventName, 'general-event');
  const categorySlug = slugifySegment(categoryName, 'uncategorized');
  const subCategorySlug = slugifySegment(normalizeSubCategoryLabel(subCategoryName), '');
  return [eventSlug, categorySlug, subCategorySlug].filter(Boolean).join('/');
}

/**
 * Builds the R2 object key:
 * `${eventSlug}/${categorySlug}/${subCategorySlug}/${athleteSlug}-${Date.now()}${ext}`.
 */
function buildR2FileKey({ originalName, eventName, categoryName, subCategoryName, athleteName }) {
  const rawExt = path.extname(String(originalName || '')).toLowerCase();
  const fileExtension = ALLOWED_VIDEO_EXTENSIONS.has(rawExt) ? rawExt : '.mp4';
  const athleteSlug = slugifySegment(
    athleteName || path.basename(String(originalName || 'athlete'), rawExt),
    'athlete'
  );
  const folder = buildR2FolderPath({ eventName, categoryName, subCategoryName });
  return `${folder}/${athleteSlug}-${Date.now()}${fileExtension}`;
}

function buildR2PublicUrl(fileKey, config = getR2Config()) {
  return `${config.publicUrl}/${fileKey}`;
}

/**
 * Creates a short-lived presigned PUT URL so the browser uploads the video straight
 * to Cloudflare R2 instead of streaming it through this server.
 */
async function createR2PresignedUpload({ fileKey, contentType, expiresIn = 900 }) {
  const config = getR2Config();
  const command = new PutObjectCommand({
    Bucket: config.bucketName,
    Key: fileKey,
    ContentType: contentType,
  });
  const uploadUrl = await getSignedUrl(getR2Client(config), command, { expiresIn });
  return { uploadUrl, publicUrl: buildR2PublicUrl(fileKey, config), fileKey, expiresIn };
}

/**
 * Returns { contentLength, contentType } of an R2 object, or null if it does not exist.
 */
async function headR2Object(fileKey) {
  const config = getR2Config();
  try {
    const head = await getR2Client(config).send(new HeadObjectCommand({ Bucket: config.bucketName, Key: fileKey }));
    return { contentLength: Number(head.ContentLength || 0), contentType: head.ContentType || '' };
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return null;
    throw err;
  }
}

async function deleteR2Object(fileKey) {
  const config = getR2Config();
  await getR2Client(config).send(new DeleteObjectCommand({ Bucket: config.bucketName, Key: fileKey }));
}

/**
 * Tier 1: Upload video stream directly to Cloudflare R2 via @aws-sdk/client-s3.
 */
async function uploadVideoToR2({
  filePath,
  originalName,
  mimeType,
  eventName,
  categoryName,
  subCategoryName,
  athleteName,
}) {
  const config = getR2Config();
  const s3Client = getR2Client(config);
  const bucketName = config.bucketName;
  const fileKey = buildR2FileKey({
    originalName: originalName || filePath,
    eventName,
    categoryName,
    subCategoryName,
    athleteName,
  });

  const stat = fs.statSync(filePath);
  const fileStream = fs.createReadStream(filePath);
  fileStream.on('error', () => {});
  const abortController = new AbortController();
  const timeoutMs = Number(process.env.R2_UPLOAD_TIMEOUT_MS) || DEFAULT_R2_TIMEOUT_MS;
  const timer = setTimeout(() => abortController.abort(), timeoutMs);

  try {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: fileKey,
        Body: fileStream,
        ContentLength: stat.size,
        ContentType: mimeType || 'video/mp4',
      }),
      { abortSignal: abortController.signal }
    );
  } catch (err) {
    fileStream.destroy();
    if (err?.name === 'AbortError' || abortController.signal.aborted) {
      throw new Error(`Cloudflare R2 upload timed out after ${timeoutMs}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (!fileStream.destroyed) {
      fileStream.destroy();
    }
  }

  return {
    videoUrl: buildR2PublicUrl(fileKey, config),
    videoProvider: 'cloudflare_r2',
    youtubeId: null,
  };
}

/**
 * Tier 3: Final fallback upload via Cloudinary.
 */
async function uploadVideoToCloudinary({ filePath, regId }) {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      'Cloudinary credentials missing in environment variables (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET).'
    );
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  });

  const result = await cloudinary.uploader.upload(filePath, {
    resource_type: 'video',
    folder: regId ? `kabirians/athlete-videos/${regId}` : 'kabirians/athlete-videos',
    use_filename: true,
    unique_filename: true,
    timeout: 300000,
  });

  const videoUrl = result?.secure_url || result?.url;
  if (!videoUrl) {
    throw new Error('Cloudinary upload did not return a valid video URL.');
  }

  return {
    videoUrl,
    videoProvider: 'cloudinary',
    youtubeId: null,
  };
}

/**
 * 3-Tier Resilient Video Upload Waterfall:
 *   1. Cloudflare R2 (Primary)
 *   2. YouTube Data API v3 Unlisted (Backup 1)
 *   3. Cloudinary (Backup 2 / Final Fallback)
 */
async function uploadVideoWithFailover({
  filePath,
  originalName,
  mimeType,
  title,
  description,
  regId,
  eventName,
  categoryName,
  subCategoryName,
  athleteName,
}) {
  const errors = [];

  // Tier 1: Cloudflare R2
  try {
    return await uploadVideoToR2({
      filePath,
      originalName,
      mimeType,
      eventName,
      categoryName,
      subCategoryName,
      athleteName,
    });
  } catch (r2Err) {
    errors.push(`R2: ${r2Err?.message || String(r2Err)}`);
    console.warn('[VideoUpload] Tier 1 (Cloudflare R2) failed, failing over to YouTube:', r2Err?.message || r2Err);
  }

  // Tier 2: YouTube Data API v3 (Unlisted)
  try {
    const ytResult = await uploadVideoToYouTube({ filePath, title, description });
    return {
      videoUrl: ytResult.videoUrl,
      videoProvider: 'youtube',
      youtubeId: ytResult.videoId || null,
    };
  } catch (ytErr) {
    errors.push(`YouTube: ${ytErr?.message || String(ytErr)}`);
    console.warn('[VideoUpload] Tier 2 (YouTube) failed, failing over to Cloudinary:', ytErr?.message || ytErr);
  }

  // Tier 3: Cloudinary
  try {
    return await uploadVideoToCloudinary({ filePath, regId });
  } catch (cldErr) {
    errors.push(`Cloudinary: ${cldErr?.message || String(cldErr)}`);
    console.error('[VideoUpload] Tier 3 (Cloudinary) failed:', cldErr?.message || cldErr);
    throw new Error(`All video storage providers failed (${errors.join(' | ')})`);
  }
}

/**
 * Infers videoProvider from a manually pasted external URL.
 */
function detectVideoProvider(url, ytId) {
  if (ytId || extractYouTubeId(url)) return 'youtube';
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  const r2PublicBase = (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if ((r2PublicBase && trimmed.startsWith(r2PublicBase)) || /\.r2\.(dev|cloudflarestorage\.com)/i.test(trimmed)) {
    return 'cloudflare_r2';
  }
  if (/cloudinary\.com/i.test(trimmed)) {
    return 'cloudinary';
  }
  return null;
}

module.exports = {
  getR2Config,
  getR2Client,
  normalizeSubCategoryLabel,
  buildR2FolderPath,
  buildR2FileKey,
  buildR2PublicUrl,
  createR2PresignedUpload,
  headR2Object,
  deleteR2Object,
  uploadVideoToR2,
  uploadVideoToCloudinary,
  uploadVideoWithFailover,
  detectVideoProvider,
  slugifySegment,
};

const fs = require('fs');
const path = require('path');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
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
 * Tier 1: Upload video stream directly to Cloudflare R2 via @aws-sdk/client-s3.
 */
async function uploadVideoToR2({
  filePath,
  originalName,
  mimeType,
  eventName,
  categoryName,
  athleteName,
}) {
  const endpoint = (process.env.R2_ENDPOINT || '').trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucketName = (process.env.R2_BUCKET_NAME || '').trim();
  const publicUrl = (process.env.R2_PUBLIC_URL || '').trim();

  if (!endpoint || !accessKeyId || !secretAccessKey || !bucketName || !publicUrl) {
    throw new Error(
      'Cloudflare R2 credentials missing in environment variables (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL).'
    );
  }

  const s3Client = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });

  const fileExtension = path.extname(originalName || filePath) || '.mp4';
  const eventSlug = slugifySegment(eventName, 'general-event');
  const categorySlug = slugifySegment(categoryName, 'uncategorized');
  const athleteSlug = slugifySegment(
    athleteName || path.basename(originalName || 'athlete', fileExtension),
    'athlete'
  );
  const fileKey = `${eventSlug}/${categorySlug}/${athleteSlug}-${Date.now()}${fileExtension}`;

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

  const cleanBase = publicUrl.replace(/\/+$/, '');
  return {
    videoUrl: `${cleanBase}/${fileKey}`,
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
  uploadVideoToR2,
  uploadVideoToCloudinary,
  uploadVideoWithFailover,
  detectVideoProvider,
  slugifySegment,
};

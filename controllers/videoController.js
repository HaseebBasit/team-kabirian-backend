const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const Event = require('../models/Event');
const Category = require('../models/Category');
const Registration = require('../models/Registration');
const { JWT_SECRET } = require('../config/security');
const { extractYouTubeId, normalizeVideoUrl } = require('../utils/youtubeService');
const {
  uploadVideoWithFailover,
  detectVideoProvider,
  buildR2FileKey,
  buildR2PublicUrl,
  createR2PresignedUpload,
  headR2Object,
  deleteR2Object,
} = require('../utils/videoStorageService');
const {
  findTargetAthlete,
  findTargetAthleteCategory,
  applyVideoToAthleteCategory,
  resolveSlotSubCategory,
} = require('../utils/categoryMatcher');

const VIDEO_UPLOAD_TIMEOUT_MS = 600000; // 10 minutes (matches server.timeout)
const MAX_VIDEO_BYTES = 500 * 1024 * 1024; // 500MB, same limit as the multipart fallback
const PRESIGN_EXPIRES_SECONDS = 900; // 15 minutes to *start* the PUT; an upload in progress is not cut off
const UPLOAD_TOKEN_TTL = '3h'; // time allowed between presign and confirm (slow connections)
const VIDEO_EXT_RE = /\.(mp4|mov|avi|wmv|mkv|webm|m4v|3gp|flv)$/i;

// Upload tokens are signed with a key derived from JWT_SECRET, so they can never be
// accepted as login tokens (and login tokens can never confirm an upload).
const UPLOAD_TOKEN_KEY = crypto.createHash('sha256').update(`${JWT_SECRET}:r2-video-upload`).digest('hex');

/**
 * Heroku's router ends a request (H12) when the dyno sends no byte within 30s of receiving
 * the full body; streaming a large video on to R2/YouTube/Cloudinary takes longer than that.
 * This commits a 200 JSON response and writes whitespace (valid leading JSON) until the
 * final body is ready. Failures are reported in the body as { success: false, statusCode }.
 */
function startJsonHeartbeat(res, intervalMs = 15000) {
  res.status(200);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.write(' ');
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(' ');
  }, intervalMs);
  return {
    finish(body) {
      clearInterval(timer);
      if (!res.writableEnded) res.end(JSON.stringify(body));
    },
  };
}

/**
 * Loads a registration and resolves the exact (athlete + category) slot, enforcing the
 * admin video-submission lock. Returns { error: { status, body } } on failure.
 */
async function resolveVideoSlot(regId, { athleteId, athleteIndex, athleteName, categoryId, categoryIndex, categoryName, subCategory, division }) {
  const reg = await Registration.findById(regId);
  if (!reg) {
    return { error: { status: 404, body: { success: false, message: 'Registration record not found.' } } };
  }

  const event = reg.eventId ? await Event.findById(reg.eventId._id || reg.eventId).lean() : null;
  const isEventUnlocked = Boolean(event && (event.videoSubmissionsOpen || event.isVideoUnlocked));
  if (!isEventUnlocked && !reg.isVideoUnlocked) {
    return {
      error: {
        status: 403,
        body: {
          success: false,
          message: 'Online video submissions are currently locked by administration for this tournament.',
          isLocked: true,
        },
      },
    };
  }

  const { athlete: targetAth, athleteIndex: matchedIndex } = findTargetAthlete(reg.athletes, {
    athleteId,
    athleteIndex,
    athleteName,
  });
  if (!targetAth) {
    return {
      error: {
        status: 404,
        body: { success: false, message: 'Could not find the specified athlete inside this registration batch.' },
      },
    };
  }

  const categoryNameMap = {};
  const rawCatList = Array.isArray(targetAth.selectedCategories) && targetAth.selectedCategories.length > 0
    ? targetAth.selectedCategories
    : Array.isArray(targetAth.categories)
    ? targetAth.categories
    : [];
  const needsCatLookup = rawCatList.some(
    (c) => typeof c === 'string' || (typeof c === 'object' && c !== null && !c.categoryName && !c.name)
  );
  if (needsCatLookup) {
    const catDocs = await Category.find().select('_id name title').lean();
    catDocs.forEach((c) => {
      if (c._id) categoryNameMap[String(c._id)] = c.name || c.title || '';
    });
  }

  const catTarget = findTargetAthleteCategory(targetAth, {
    categoryId,
    categoryIndex,
    categoryName,
    subCategory,
    division,
    categoryNameMap,
  });
  if (!catTarget) {
    return {
      error: { status: 404, body: { success: false, message: 'Could not find the specified category for this athlete.' } },
    };
  }

  const resolvedCategoryName = (
    catTarget.categoryName ||
    categoryName ||
    targetAth.categoryName ||
    targetAth.subCategory ||
    ''
  ).trim();
  const resolvedSubCategoryName = resolveSlotSubCategory(catTarget.catEntry, targetAth, { subCategory, division });

  return { reg, event, targetAth, matchedIndex, catTarget, resolvedCategoryName, resolvedSubCategoryName };
}

const pickSlotFields = (src = {}) => ({
  athleteId: src.athleteId,
  athleteIndex: src.athleteIndex,
  athleteName: src.athleteName,
  categoryId: src.categoryId,
  categoryIndex: src.categoryIndex,
  categoryName: src.categoryName,
  subCategory: src.subCategory,
  division: src.division,
});

/**
 * POST /api/v1/portal/videos/presign
 * Returns a 15-minute presigned PUT URL so the browser uploads straight to Cloudflare R2.
 * Body: { registrationId, athleteId, athleteIndex, categoryId, categoryIndex, categoryName, subCategory, fileName, fileType, fileSize }
 */
exports.presignVideoUpload = async (req, res) => {
  try {
    const regId = req.body.registrationId || req.body.regId;
    const fileName = String(req.body.fileName || '').trim();
    const fileType = String(req.body.fileType || '').trim().toLowerCase();
    const fileSize = Number(req.body.fileSize);

    if (!fileName || !(fileType.startsWith('video/') || VIDEO_EXT_RE.test(fileName))) {
      return res.status(400).json({ success: false, message: 'Only video files (MP4, MOV, WEBM, MKV, etc.) are allowed.' });
    }
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      return res.status(400).json({ success: false, message: 'The selected video file is empty or unreadable.' });
    }
    if (fileSize > MAX_VIDEO_BYTES) {
      return res.status(413).json({ success: false, message: 'Video file size exceeds the 500MB limit.' });
    }

    const slot = await resolveVideoSlot(regId, pickSlotFields(req.body));
    if (slot.error) return res.status(slot.error.status).json(slot.error.body);
    const { reg, event, targetAth, matchedIndex, catTarget, resolvedCategoryName, resolvedSubCategoryName } = slot;

    // Browsers report an empty type for some containers (e.g. .mkv on Windows); the PUT
    // must send exactly the Content-Type that was signed, so the server decides it.
    const contentType = /^video\/[a-z0-9.+-]+$/.test(fileType) ? fileType : 'video/mp4';
    const fileKey = buildR2FileKey({
      originalName: fileName,
      eventName: (event?.title || reg.eventTitle || '').trim(),
      categoryName: resolvedCategoryName,
      subCategoryName: resolvedSubCategoryName,
      athleteName: (targetAth.name || '').trim(),
    });

    const presigned = await createR2PresignedUpload({
      fileKey,
      contentType,
      expiresIn: PRESIGN_EXPIRES_SECONDS,
    });

    // Binds the object key to this user, registration and exact (athlete + category) slot.
    const uploadToken = jwt.sign(
      {
        uid: String(req.user._id),
        regId: String(reg._id),
        fileKey,
        athleteId: targetAth._id ? String(targetAth._id) : null,
        athleteIndex: matchedIndex,
        categoryId: catTarget.categoryId ? String(catTarget.categoryId) : null,
        categoryIndex: catTarget.catIndex,
        categoryName: resolvedCategoryName,
        subCategory: catTarget.subCategory || '',
      },
      UPLOAD_TOKEN_KEY,
      { algorithm: 'HS256', expiresIn: UPLOAD_TOKEN_TTL, audience: 'r2-video-upload' }
    );

    return res.status(200).json({
      success: true,
      uploadUrl: presigned.uploadUrl,
      publicUrl: presigned.publicUrl,
      fileKey,
      contentType,
      expiresIn: presigned.expiresIn,
      uploadToken,
      videoProvider: 'cloudflare_r2',
    });
  } catch (err) {
    console.error('Video presign error:', err);
    return res.status(500).json({
      success: false,
      message: 'Could not prepare the secure cloud upload.',
    });
  }
};

/**
 * POST /api/v1/portal/videos/confirm-upload
 * Called after the browser's direct PUT to R2 succeeds. Verifies the object exists and
 * saves it to the exact (athlete + category) slot. Idempotent, so it is safe to retry.
 * Body: { registrationId, uploadToken }
 */
exports.confirmVideoUpload = async (req, res) => {
  try {
    const regId = String(req.body.registrationId || req.body.regId || '');
    let claims;
    try {
      claims = jwt.verify(String(req.body.uploadToken || ''), UPLOAD_TOKEN_KEY, {
        algorithms: ['HS256'],
        audience: 'r2-video-upload',
      });
    } catch (e) {
      return res.status(400).json({
        success: false,
        message: 'This upload session has expired or is invalid. Please upload the video again.',
      });
    }
    if (claims.regId !== regId || claims.uid !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'This upload does not belong to this registration.' });
    }

    const head = await headR2Object(claims.fileKey);
    if (!head) {
      return res.status(409).json({
        success: false,
        message: 'The video did not reach cloud storage. Please upload it again.',
      });
    }
    if (head.contentLength > MAX_VIDEO_BYTES) {
      await deleteR2Object(claims.fileKey).catch((e) => console.error('R2 oversize cleanup failed:', e?.message || e));
      return res.status(413).json({ success: false, message: 'Video file size exceeds the 500MB limit.' });
    }

    const slot = await resolveVideoSlot(regId, {
      athleteId: claims.athleteId,
      athleteIndex: claims.athleteIndex,
      categoryId: claims.categoryId,
      categoryIndex: claims.categoryIndex,
      categoryName: claims.categoryName,
      subCategory: claims.subCategory,
    });
    if (slot.error) return res.status(slot.error.status).json(slot.error.body);
    const { reg, targetAth, matchedIndex, catTarget, resolvedCategoryName } = slot;

    const videoUrl = buildR2PublicUrl(claims.fileKey);
    const submittedAt = new Date();
    applyVideoToAthleteCategory(targetAth, catTarget, {
      videoUrl,
      videoProvider: 'cloudflare_r2',
      youtubeId: null,
      submittedAt,
    });
    reg.markModified('athletes');
    await reg.save();

    const athleteLabel = targetAth.name || 'athlete';
    return res.status(200).json({
      success: true,
      message: 'Video submitted successfully!',
      data: {
        registrationId: reg._id,
        athleteId: targetAth._id,
        athleteIndex: matchedIndex,
        athleteName: athleteLabel,
        categoryId: catTarget.categoryId || null,
        categoryIndex: catTarget.catIndex,
        categoryName: resolvedCategoryName,
        subCategory: catTarget.subCategory || '',
        videoUrl,
        videoProvider: 'cloudflare_r2',
        youtubeId: null,
        videoStatus: 'submitted',
        submittedAt,
        fileSize: head.contentLength,
      },
      updatedRegistration: reg,
    });
  } catch (err) {
    console.error('Video confirm-upload error:', err);
    return res.status(500).json({
      success: false,
      message: 'The video was uploaded but could not be saved. Please try again.',
    });
  }
};

/**
 * Middleware to extend the request/response timeout before Multer streams large videos.
 */
exports.setVideoUploadTimeout = (req, res, next) => {
  if (req.setTimeout) req.setTimeout(VIDEO_UPLOAD_TIMEOUT_MS);
  if (res.setTimeout) res.setTimeout(VIDEO_UPLOAD_TIMEOUT_MS);
  next();
};

/**
 * Uploads athlete performance video using the 3-tier resilient waterfall:
 *   1. Cloudflare R2 (Primary)
 *   2. YouTube Data API v3 Unlisted (Backup 1)
 *   3. Cloudinary (Backup 2)
 * and permanently binds videoUrl + videoProvider + youtubeId to the athlete in MongoDB.
 */
exports.uploadAthleteVideo = async (req, res) => {
  if (req.setTimeout) req.setTimeout(VIDEO_UPLOAD_TIMEOUT_MS);
  if (res.setTimeout) res.setTimeout(VIDEO_UPLOAD_TIMEOUT_MS);

  const tempFilePath = req.file?.path;
  let heartbeat = null;
  const reply = (status, body) =>
    heartbeat ? heartbeat.finish({ ...body, statusCode: status }) : res.status(status).json(body);

  try {
    const regId = req.params.regId || req.body.regId || req.body.registrationId;
    const {
      athleteId,
      athleteIndex,
      athleteName,
      categoryId,
      categoryIndex,
      categoryName,
      subCategory,
      division,
      videoUrl: linkUrl,
      videoLink,
    } = req.body;

    if (!regId) {
      return res.status(400).json({ success: false, message: 'Registration ID (regId) is required.' });
    }

    const reg = await Registration.findById(regId);
    if (!reg) {
      return res.status(404).json({ success: false, message: 'Registration record not found.' });
    }

    // Video Submission Lock Enforcement:
    // Event must be explicitly unlocked by admin (or team explicitly unlocked)
    const event = reg.eventId ? await Event.findById(reg.eventId._id || reg.eventId).lean() : null;
    const isEventUnlocked = Boolean(event && (event.videoSubmissionsOpen || event.isVideoUnlocked));
    const isRegUnlocked = Boolean(reg.isVideoUnlocked);

    if (!isEventUnlocked && !isRegUnlocked) {
      return res.status(403).json({
        success: false,
        message: 'Online video submissions are currently locked by administration for this tournament.',
        isLocked: true,
      });
    }

    // 1. Strict Athlete & Category Match BEFORE uploading to storage
    const { athlete: targetAth, athleteIndex: matchedIndex } = findTargetAthlete(reg.athletes, {
      athleteId,
      athleteIndex,
      athleteName,
    });

    if (!targetAth) {
      return res.status(404).json({
        success: false,
        message: 'Could not find the specified athlete inside this registration batch.',
      });
    }

    const categoryNameMap = {};
    const rawCatList = Array.isArray(targetAth.selectedCategories) && targetAth.selectedCategories.length > 0
      ? targetAth.selectedCategories
      : Array.isArray(targetAth.categories)
      ? targetAth.categories
      : [];
    const needsCatLookup = rawCatList.some(
      (c) => typeof c === 'string' || (typeof c === 'object' && c !== null && !c.categoryName && !c.name)
    );
    if (needsCatLookup) {
      const catDocs = await Category.find().select('_id name title').lean();
      catDocs.forEach((c) => {
        if (c._id) categoryNameMap[String(c._id)] = c.name || c.title || '';
      });
    }

    const catTarget = findTargetAthleteCategory(targetAth, {
      categoryId,
      categoryIndex,
      categoryName,
      subCategory,
      division,
      categoryNameMap,
    });

    if (!catTarget) {
      return res.status(404).json({
        success: false,
        message: 'Could not find the specified category for this athlete.',
      });
    }

    let finalVideoUrl = null;
    let finalVideoProvider = null;
    let finalYoutubeId = null;
    const resolvedCategoryName = (
      catTarget.categoryName ||
      categoryName ||
      targetAth.categoryName ||
      targetAth.subCategory ||
      ''
    ).trim();

    // 2. If physical file was uploaded via Multer, run 3-Tier Failover Waterfall
    if (tempFilePath) {
      const cleanAthleteName = (targetAth.name || athleteName || 'Athlete').trim();
      const cleanEventName = (event?.title || req.body.eventName || reg.eventTitle || '').trim();
      const cleanCategory = resolvedCategoryName || 'Open Routine';
      const eventTitle = event?.title ? `${event.title} - ` : '';
      const teamLabel = reg.teamName ? ` | Team: ${reg.teamName}` : '';
      const youtubeTitle = `${cleanAthleteName} - ${cleanCategory}`.slice(0, 100);
      const youtubeDescription = `${eventTitle}Team Kabirians Tournament Footage${teamLabel}`;

      // The file is fully received; keep the connection alive while it is pushed to storage.
      heartbeat = startJsonHeartbeat(res);

      const uploadResult = await uploadVideoWithFailover({
        filePath: tempFilePath,
        originalName: req.file?.originalname,
        mimeType: req.file?.mimetype,
        title: youtubeTitle,
        description: youtubeDescription,
        regId: String(reg._id),
        eventName: cleanEventName,
        categoryName: resolvedCategoryName,
        subCategoryName: resolveSlotSubCategory(catTarget.catEntry, targetAth, { subCategory, division }),
        athleteName: cleanAthleteName,
      });

      finalVideoUrl = uploadResult.videoUrl;
      finalVideoProvider = uploadResult.videoProvider;
      finalYoutubeId = uploadResult.youtubeId || null;
    } else {
      // 3. If a video URL or YouTube link was provided
      const inputUrl = (linkUrl || videoLink || '').trim();
      if (!inputUrl) {
        return res.status(400).json({
          success: false,
          message: 'Please provide either a video file or a video URL.',
        });
      }

      const extractedId = extractYouTubeId(inputUrl);
      if (extractedId) {
        finalYoutubeId = extractedId;
        finalVideoUrl = `https://www.youtube.com/watch?v=${extractedId}`;
        finalVideoProvider = 'youtube';
      } else {
        finalVideoUrl = normalizeVideoUrl(inputUrl);
        finalYoutubeId = null;
        finalVideoProvider = detectVideoProvider(finalVideoUrl, null);
      }
    }

    // 4. MongoDB Persistence on matched athlete category (and root if index 0 / single-category)
    const submittedAt = new Date();
    applyVideoToAthleteCategory(targetAth, catTarget, {
      videoUrl: finalVideoUrl,
      videoProvider: finalVideoProvider,
      youtubeId: finalYoutubeId,
      submittedAt,
    });

    reg.markModified('athletes');
    await reg.save();

    return reply(200, {
      success: true,
      message: `Video successfully saved for ${targetAth.name}${resolvedCategoryName ? ` (${resolvedCategoryName})` : ''}!`,
      data: {
        registrationId: reg._id,
        athleteId: targetAth._id,
        athleteIndex: matchedIndex,
        athleteName: targetAth.name,
        categoryId: catTarget.categoryId || null,
        categoryIndex: catTarget.catIndex,
        categoryName: resolvedCategoryName,
        subCategory: catTarget.subCategory || '',
        videoUrl: finalVideoUrl,
        videoProvider: finalVideoProvider,
        youtubeId: finalYoutubeId,
        privacyStatus: finalVideoProvider === 'youtube' ? 'unlisted' : 'external',
        videoStatus: 'submitted',
        submittedAt,
      },
    });
  } catch (err) {
    console.error('Athlete video upload error:', err);
    return reply(500, {
      success: false,
      message: 'The video could not be uploaded to any storage provider. Please try again.',
    });
  } finally {
    // Local disk cleanup: Always delete temporary file from disk immediately
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath);
      } catch (cleanupErr) {
        console.error('Error removing temporary video file:', cleanupErr);
      }
    }
  }
};

/**
 * Standalone direct video upload with 3-tier failover (Cloudflare R2 -> YouTube Unlisted -> Cloudinary)
 */
exports.directYouTubeUpload = async (req, res) => {
  if (req.setTimeout) req.setTimeout(VIDEO_UPLOAD_TIMEOUT_MS);
  if (res.setTimeout) res.setTimeout(VIDEO_UPLOAD_TIMEOUT_MS);

  const tempFilePath = req.file?.path;
  try {
    if (!tempFilePath) {
      return res.status(400).json({ success: false, message: 'No video file uploaded.' });
    }

    const { title, description, eventName, categoryId, categoryName, subCategory, division, athleteName } = req.body;
    let resolvedCategoryName = (categoryName || '').trim();
    if (!resolvedCategoryName && categoryId) {
      try {
        const catDoc = await Category.findById(categoryId).select('name title').lean();
        if (catDoc) resolvedCategoryName = (catDoc.name || catDoc.title || '').trim();
      } catch (e) {}
    }
    const result = await uploadVideoWithFailover({
      filePath: tempFilePath,
      originalName: req.file?.originalname,
      mimeType: req.file?.mimetype,
      title: title || 'Team Kabirians Tournament Footage',
      description: description || 'Team Kabirians Tournament Footage',
      regId: 'direct',
      eventName: eventName || '',
      categoryName: resolvedCategoryName,
      subCategoryName: subCategory || division || '',
      athleteName: athleteName || title || '',
    });

    return res.status(200).json({
      success: true,
      message: `Video successfully uploaded via ${result.videoProvider}!`,
      data: {
        ...result,
        videoId: result.youtubeId,
      },
    });
  } catch (err) {
    console.error('Direct video upload error:', err);
    return res.status(500).json({
      success: false,
      message: 'Server error. Please try again.',
    });
  } finally {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath);
      } catch (e) {
        console.error('Error deleting temp video file:', e);
      }
    }
  }
};

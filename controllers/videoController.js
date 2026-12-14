const fs = require('fs');
const Event = require('../models/Event');
const Category = require('../models/Category');
const Registration = require('../models/Registration');
const { extractYouTubeId, normalizeVideoUrl } = require('../utils/youtubeService');
const { uploadVideoWithFailover, detectVideoProvider } = require('../utils/videoStorageService');
const {
  findTargetAthlete,
  findTargetAthleteCategory,
  applyVideoToAthleteCategory,
} = require('../utils/categoryMatcher');

const VIDEO_UPLOAD_TIMEOUT_MS = 300000; // 5 minutes

/**
 * Middleware to ensure 5-minute request/response timeout before Multer streams large videos.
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

      const uploadResult = await uploadVideoWithFailover({
        filePath: tempFilePath,
        originalName: req.file?.originalname,
        mimeType: req.file?.mimetype,
        title: youtubeTitle,
        description: youtubeDescription,
        regId: String(reg._id),
        eventName: cleanEventName,
        categoryName: resolvedCategoryName,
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

    return res.status(200).json({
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
    return res.status(500).json({
      success: false,
      message: 'Server error. Please try again.',
      error: err.toString(),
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

    const { title, description, eventName, categoryId, categoryName, athleteName } = req.body;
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

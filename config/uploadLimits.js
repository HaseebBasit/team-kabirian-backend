// Single source for the athlete video size limit (direct-to-R2 presign, confirm and the multipart fallback).
const MAX_VIDEO_MB = 850;
const MAX_VIDEO_BYTES = MAX_VIDEO_MB * 1024 * 1024;
const VIDEO_TOO_LARGE_MESSAGE = `Video file size exceeds the ${MAX_VIDEO_MB} MB limit.`;

module.exports = { MAX_VIDEO_MB, MAX_VIDEO_BYTES, VIDEO_TOO_LARGE_MESSAGE };

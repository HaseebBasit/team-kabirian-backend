// Central security configuration. There are deliberately NO fallback secrets:
// if a secret is missing, the server refuses to start (JWT) or the feature is
// disabled (admin key) instead of silently using a guessable default.
const crypto = require('crypto');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[FATAL] JWT_SECRET is not set. Refusing to start.');
  process.exit(1);
}
if (JWT_SECRET.length < 32) {
  console.warn('[SECURITY] JWT_SECRET is shorter than 32 characters. Rotate it to a long random value.');
}

const ADMIN_SECRET_KEY = String(process.env.ADMIN_SECRET_KEY || '').trim().replace(/^["']|["']$/g, '');

const USER_TOKEN_TTL = '7d';
const ADMIN_TOKEN_TTL = '12h';

// Maximum simultaneous admin/judge portal members supported behind shared networks.
const parsedMaxAdmins = Number(process.env.MAX_ADMIN_MEMBERS);
const MAX_ADMIN_MEMBERS =
  Number.isInteger(parsedMaxAdmins) && parsedMaxAdmins > 0 ? parsedMaxAdmins : 10;

// Origins allowed to call the API from a browser. Override with a comma-separated
// ALLOWED_ORIGINS env var; localhost is only allowed outside production.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://www.tkdloverspak.com,https://tkdloverspak.com')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push('http://localhost:3000', 'http://127.0.0.1:3000');
}

// Constant-time string comparison (prevents timing attacks on the admin key).
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

module.exports = {
  JWT_SECRET,
  ADMIN_SECRET_KEY,
  USER_TOKEN_TTL,
  ADMIN_TOKEN_TTL,
  MAX_ADMIN_MEMBERS,
  allowedOrigins,
  safeEqual,
};

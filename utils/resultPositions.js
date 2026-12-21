/**
 * Official result positions (medals) and the parsing rules shared by every results endpoint.
 *
 * Records saved before December 2026 used labels such as "1st (Gold 🥇)", "3rd (Bronze 🥉)",
 * "Bronze" or "Participant". They are never rewritten in the database; new writes are
 * normalised to one of RESULT_POSITIONS, and the frontend maps the old labels for display.
 */
const RESULT_POSITIONS = ['Gold', 'Silver', '1st Bronze', '2nd Bronze', 'Participation'];

// Order in which a pool's scores (high -> low) receive positions; everyone after them gets Participation.
const RANKED_POSITIONS = ['Gold', 'Silver', '1st Bronze', '2nd Bronze'];

const MAX_POOLS = 20;
const MAX_SCORE = 100000;
const MAX_NOTES_LENGTH = 1000;

/**
 * Maps a requested position (new or legacy label) to its canonical value.
 * Returns '' when nothing was picked (score saved, medal pending) and null when the value is invalid.
 */
function normalizePosition(raw) {
  if (raw === undefined || raw === null) return '';
  const value = String(raw).trim();
  if (!value) return '';

  const exact = RESULT_POSITIONS.find((p) => p.toLowerCase() === value.toLowerCase());
  if (exact) return exact;

  const lower = value.toLowerCase();
  if (lower.includes('gold')) return 'Gold';
  if (lower.includes('silver')) return 'Silver';
  if (lower.includes('bronze')) return /\b2nd\b|second/.test(lower) ? '2nd Bronze' : '1st Bronze';
  if (lower.startsWith('particip')) return 'Participation';
  return null;
}

/**
 * Parses a score. Returns null for "no score", NaN when the value is not a valid number.
 */
function parseScore(raw) {
  if (raw === undefined || raw === null) return null;
  const value = typeof raw === 'number' ? raw : String(raw).trim();
  if (value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_SCORE) return NaN;
  return Math.round(num * 1000) / 1000;
}

/**
 * Parses a pool number. Returns null for "no pool", NaN when invalid.
 * Accepts 3, "3", "Pool 3" and letters "A".."T" (Pool A = 1).
 */
function parsePool(raw) {
  if (raw === undefined || raw === null) return null;
  let value = String(raw).trim();
  if (value === '' || value.toLowerCase() === 'unassigned') return null;
  value = value.replace(/^pool\s*/i, '');
  let num;
  if (/^[a-z]$/i.test(value)) {
    num = value.toUpperCase().charCodeAt(0) - 64;
  } else {
    num = Number(value);
  }
  if (!Number.isInteger(num) || num < 1 || num > MAX_POOLS) return NaN;
  return num;
}

function cleanNotes(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().slice(0, MAX_NOTES_LENGTH);
}

module.exports = {
  RESULT_POSITIONS,
  RANKED_POSITIONS,
  MAX_POOLS,
  normalizePosition,
  parseScore,
  parsePool,
  cleanNotes,
};

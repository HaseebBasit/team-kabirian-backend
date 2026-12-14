/**
 * Checks (default) or applies (--apply) the Cloudflare R2 bucket CORS rule that lets
 * browsers PUT videos straight to R2 with a presigned URL.
 *
 *   node scripts/configure-r2-cors.js            # read-only: show rules, test each origin
 *   node scripts/configure-r2-cors.js --apply    # add/replace the direct-upload rule
 *
 * Needs R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME in the
 * environment (or backend .env). The R2 API token must have "Admin Read & Write"
 * permission to change bucket CORS; "Object Read & Write" tokens can only upload.
 * Origins come from ALLOWED_ORIGINS (comma-separated), defaulting to the production site.
 * Alternative without a token: Cloudflare dashboard > R2 > bucket > Settings > CORS Policy,
 * and paste the JSON this script prints.
 *
 * Also runs on backend startup (server.js -> ensureR2Cors with apply: 'if-needed'): it only
 * writes when PUT is blocked, and a token without bucket-admin rights just logs a warning.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
const { GetBucketCorsCommand, PutBucketCorsCommand } = require('@aws-sdk/client-s3');
const { getR2Config, getR2Client } = require('../utils/videoStorageService');

const RULE_ID = 'tkd-direct-video-upload';

const matchesOrigin = (pattern, origin) =>
  pattern === '*' ||
  pattern === origin ||
  (pattern.includes('*') &&
    new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(origin));

const allowsPut = (rules, origin) =>
  rules.some(
    (r) =>
      (r.AllowedMethods || []).map((m) => m.toUpperCase()).includes('PUT') &&
      (r.AllowedOrigins || []).some((p) => matchesOrigin(p, origin)) &&
      (r.AllowedHeaders || []).some((h) => h === '*' || h.toLowerCase() === 'content-type')
  );

const getOrigins = (includeLocalhost = false) => {
  const origins = (process.env.ALLOWED_ORIGINS || 'https://www.tkdloverspak.com,https://tkdloverspak.com')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (includeLocalhost) origins.push('http://localhost:3000');
  return origins;
};

/**
 * Checks the bucket CORS rules for direct browser PUT uploads.
 *   apply: false        -> read-only report
 *   apply: 'if-needed'  -> write the rule only when some origin is blocked (startup)
 *   apply: true         -> always (re)write the rule (CLI --apply)
 * Existing rules from other IDs are always kept. Returns { blocked, applied }.
 */
async function ensureR2Cors({ apply = false, includeLocalhost = false, verbose = true, log = console.log } = {}) {
  const config = getR2Config();
  const client = getR2Client(config);
  const Bucket = config.bucketName;
  const origins = getOrigins(includeLocalhost);
  const uploadRule = {
    ID: RULE_ID,
    AllowedOrigins: origins,
    AllowedMethods: ['PUT', 'GET', 'HEAD'],
    AllowedHeaders: ['content-type'],
    ExposeHeaders: ['ETag'],
    MaxAgeSeconds: 3600,
  };

  let rules = [];
  try {
    const current = await client.send(new GetBucketCorsCommand({ Bucket }));
    rules = current.CORSRules || [];
  } catch (err) {
    if (err?.name !== 'NoSuchCORSConfiguration' && err?.$metadata?.httpStatusCode !== 404) throw err;
  }

  const blocked = origins.filter((o) => !allowsPut(rules, o));
  if (verbose) {
    log(`Bucket "${Bucket}" has ${rules.length} CORS rule(s):`);
    log(JSON.stringify(rules, null, 2));
    origins.forEach((o) => log(`  PUT with Content-Type from ${o}: ${blocked.includes(o) ? 'BLOCKED' : 'ALLOWED'}`));
  }

  if (!apply || (apply === 'if-needed' && blocked.length === 0)) {
    if (!apply && blocked.length && verbose) {
      log('\nRun with --apply to add this rule (existing rules are kept):');
      log(JSON.stringify(uploadRule, null, 2));
    }
    if (apply === 'if-needed') log(`Direct uploads already allowed from: ${origins.join(', ')}`);
    return { blocked, applied: false };
  }

  const merged = [...rules.filter((r) => r.ID !== RULE_ID), uploadRule];
  await client.send(new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: merged } }));
  log(`Applied. Bucket now has ${merged.length} CORS rule(s); direct uploads allowed from: ${origins.join(', ')}`);
  return { blocked: [], applied: true };
}

module.exports = { ensureR2Cors };

if (require.main === module) {
  ensureR2Cors({ apply: process.argv.includes('--apply'), includeLocalhost: process.argv.includes('--include-localhost') })
    .then(({ blocked, applied }) => {
      if (!applied && blocked.length) process.exitCode = 2;
    })
    .catch((err) => {
      console.error('R2 CORS script failed:', err?.name || '', err?.message || err);
      process.exitCode = 1;
    });
}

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
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { GetBucketCorsCommand, PutBucketCorsCommand } = require('@aws-sdk/client-s3');
const { getR2Client } = require('../utils/videoStorageService');

const RULE_ID = 'tkd-direct-video-upload';
const APPLY = process.argv.includes('--apply');

const origins = (process.env.ALLOWED_ORIGINS || 'https://www.tkdloverspak.com,https://tkdloverspak.com')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
if (process.argv.includes('--include-localhost')) origins.push('http://localhost:3000');

const uploadRule = {
  ID: RULE_ID,
  AllowedOrigins: origins,
  AllowedMethods: ['PUT', 'GET', 'HEAD'],
  AllowedHeaders: ['content-type'],
  ExposeHeaders: ['ETag'],
  MaxAgeSeconds: 3600,
};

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

async function main() {
  const client = getR2Client();
  const Bucket = process.env.R2_BUCKET_NAME.trim();

  let rules = [];
  try {
    const current = await client.send(new GetBucketCorsCommand({ Bucket }));
    rules = current.CORSRules || [];
  } catch (err) {
    if (err?.name !== 'NoSuchCORSConfiguration' && err?.$metadata?.httpStatusCode !== 404) throw err;
  }

  console.log(`Bucket "${Bucket}" has ${rules.length} CORS rule(s):`);
  console.log(JSON.stringify(rules, null, 2));
  origins.forEach((o) => console.log(`  PUT with Content-Type from ${o}: ${allowsPut(rules, o) ? 'ALLOWED' : 'BLOCKED'}`));

  if (!APPLY) {
    if (origins.some((o) => !allowsPut(rules, o))) {
      console.log('\nRun with --apply to add this rule (existing rules are kept):');
      console.log(JSON.stringify(uploadRule, null, 2));
      process.exitCode = 2;
    }
    return;
  }

  const merged = [...rules.filter((r) => r.ID !== RULE_ID), uploadRule];
  await client.send(new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: merged } }));
  console.log(`\nApplied. Bucket now has ${merged.length} CORS rule(s); direct uploads allowed from: ${origins.join(', ')}`);
}

main().catch((err) => {
  console.error('R2 CORS script failed:', err?.name || '', err?.message || err);
  process.exit(1);
});

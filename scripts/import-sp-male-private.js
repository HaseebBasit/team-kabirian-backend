/**
 * Imports the finished Speed Punching (Male) medals from the judges' Excel sheet as PRIVATE draft result cards.
 *
 * Usage:
 *   node scripts/import-sp-male-private.js "<path to xlsx>" --dry-run   # preview, no writes
 *   node scripts/import-sp-male-private.js "<path to xlsx>"             # save the drafts
 *
 * - Only the medal positions are imported. The count / score column is never read.
 * - Cards are created with published: false. One card per event + category + division + pool (the same key
 *   the admin editor uses); a card that already exists is left exactly as it is, so re-runs are safe.
 * - Writes to the resultcards collection only.
 */
const path = require('path');
const { pathToFileURL } = require('url');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

const mongoose = require('mongoose');
const ResultCard = require('../models/ResultCard');
const { cleanStr } = require('../utils/categoryMatcher');
const { RANKED_POSITIONS, normalizePosition, parsePool } = require('../utils/resultPositions');
const { readXlsx } = require('./lib/readXlsx');

const isDryRun = process.argv.includes('--dry-run');
const filePath = process.argv.slice(2).find((a) => !a.startsWith('--'));

const CATEGORY = 'SPEED PUNCHING (MALE)';
const READY_TABS = { 'SP MALE U7': 'Under 7', 'SP MALE U14': 'Under 14', 'SP MALE U20': 'Under 20' };
const UNFINISHED_TABS = ['SP MALE U5', 'SP MALE U10', 'SP MALE U12', 'SP MALE O20'];

// The website's own flag and city detection (TypeScript; Node 22.18+ loads it directly).
const COUNTRY_HELPER = path.join(__dirname, '../../frontend/utils/countryFlag.ts');

const POOL_LABEL = /^p(?:ool)?\s*-?\s*(\d+)$/i;
const nextColumn = (column) => String.fromCharCode(column.charCodeAt(0) + 1);

const columnOf = (cells, pattern) => Object.keys(cells).find((column) => pattern.test(cells[column]));

/** Athletes of a tab with whatever the judges wrote in the Medal column and the untitled one after it. */
function readTab(tab) {
  const [header, ...body] = tab.rows;
  const athlete = columnOf(header?.cells || {}, /^(athlete|player)/i);
  const team = columnOf(header?.cells || {}, /^(team name|team$|club)/i);
  const medal = columnOf(header?.cells || {}, /^medal/i);
  if (!athlete || !team || !medal) throw new Error(`Tab "${tab.name}" has no Athlete, Team or Medal column.`);

  return body
    .filter(({ cells }) => cells[athlete])
    .map(({ number, cells }) => {
      const marks = [cells[medal], cells[nextColumn(medal)]].filter(Boolean);
      const poolMark = marks.find((mark) => POOL_LABEL.test(mark));
      const medalText = marks.filter((mark) => mark !== poolMark).join(' ');
      return {
        tab: tab.name,
        row: number,
        name: cells[athlete],
        team: cells[team] || '',
        pool: poolMark ? parsePool(poolMark.match(POOL_LABEL)[1]) : null,
        marked: marks.length > 0,
        medalText,
        position: normalizePosition(medalText),
      };
    });
}

/** Turns the marked athletes of one division into cards; whatever cannot be placed goes to `flagged`. */
function buildCards(subCategory, athletes, flagged) {
  const flag = (a, reason) =>
    flagged.push({ division: subCategory, row: a.row, athlete: a.name, team: a.team, medal: a.medalText || '-', reason });
  const pools = new Map();

  for (const a of athletes.filter((entry) => entry.marked)) {
    if (!RANKED_POSITIONS.includes(a.position) || Number.isNaN(a.pool)) {
      flag(a, RANKED_POSITIONS.includes(a.position) ? 'pool not valid, not imported' : 'no final medal, not imported');
      continue;
    }
    if (!pools.has(a.pool)) pools.set(a.pool, []);
    pools.get(a.pool).push(a);
  }

  const cards = [];
  for (const [pool, entries] of pools) {
    if (new Set(entries.map((e) => e.position)).size < entries.length) {
      entries.forEach((e) => flag(e, `${pool ? `pool ${pool}` : 'no pool'}, same medal twice: assign a pool, not imported`));
      continue;
    }
    if (!pool) entries.forEach((e) => flag(e, 'no pool: saved in the "Unassigned / Extra Pool" draft'));
    entries.sort((a, b) => RANKED_POSITIONS.indexOf(a.position) - RANKED_POSITIONS.indexOf(b.position));
    cards.push({ subCategory, pool, entries });
  }
  return cards.sort((a, b) => (a.pool || 99) - (b.pool || 99));
}

async function run() {
  if (!filePath) throw new Error('Give the path of the Excel file.');
  const { detectCountry, detectCity } = await import(pathToFileURL(COUNTRY_HELPER).href);

  const tabs = new Map(readXlsx(filePath).map((tab) => [tab.name.trim(), tab]));
  for (const name of [...Object.keys(READY_TABS), ...UNFINISHED_TABS]) {
    if (!tabs.has(name)) throw new Error(`Tab "${name}" is not in the file. Tabs: ${[...tabs.keys()].join(', ')}`);
  }

  const flagged = [];
  const cards = Object.entries(READY_TABS).flatMap(([name, subCategory]) => buildCards(subCategory, readTab(tabs.get(name)), flagged));

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000, autoIndex: false });
  const db = mongoose.connection.db;
  // Read directly: loading models/Event.js changes the indexes of the events collection.
  const categories = (await db.collection('categories').find({}, { projection: { name: 1, eventId: 1, subcategories: 1 } }).toArray())
    .filter((c) => cleanStr(c.name) === cleanStr(CATEGORY));
  if (categories.length !== 1) throw new Error(`Expected one "${CATEGORY}" category, found ${categories.length}.`);
  const [category] = categories;
  const event = await db.collection('events').findOne({ _id: category.eventId }, { projection: { title: 1 } });
  if (!event) throw new Error('The event of this category was not found.');

  const divisions = (category.subcategories || []).map((s) => (typeof s === 'string' ? s : s?.name || ''));
  const documents = cards.map(({ subCategory: wanted, pool, entries }) => {
    const subCategory = divisions.find((d) => cleanStr(d) === cleanStr(wanted));
    if (!subCategory) throw new Error(`Division "${wanted}" does not exist in ${category.name}.`);
    return {
      // Must stay identical to the key built in controllers/resultCardController.js.
      cardKey: [String(event._id).toLowerCase(), String(category._id), cleanStr(subCategory), pool || 0].join('|'),
      eventId: event._id,
      categoryId: String(category._id),
      categoryName: category.name,
      subCategory,
      pool,
      declaredBy: '',
      rows: entries.map(({ position, name, team }) => ({
        position,
        name,
        team,
        city: detectCity({ team }),
        countryCode: detectCountry({ team }).code,
      })),
      published: false,
    };
  });

  console.log(`Event:    ${event.title}\nCategory: ${category.name}\nMode:     ${isDryRun ? 'DRY RUN (nothing is saved)' : 'SAVE AS PRIVATE DRAFTS'}`);
  console.table(
    documents.flatMap((card) =>
      card.rows.map((r) => ({
        Division: card.subCategory,
        Pool: card.pool ? `P${card.pool}` : 'Unassigned / Extra',
        Position: r.position,
        'Athlete Name': r.name,
        Team: r.team,
        City: r.city || '-',
        Flag: r.countryCode,
      }))
    )
  );
  documents
    .filter((card) => card.rows.length < RANKED_POSITIONS.length)
    .forEach((card) => console.log(`Incomplete: ${card.subCategory} ${card.pool ? `P${card.pool}` : 'no pool'} has only ${card.rows.map((r) => r.position).join(', ')}`));
  console.log(`\nFlagged rows: ${flagged.length}`);
  if (flagged.length) console.table(flagged);
  console.log('Skipped tabs:');
  for (const name of UNFINISHED_TABS) {
    const medals = readTab(tabs.get(name)).filter((a) => RANKED_POSITIONS.includes(a.position)).length;
    console.log(`  ${name}: ${medals ? `${medals} medals found but this tab is set to be skipped, please check` : 'no medals assigned yet'}`);
  }

  const keys = documents.map((d) => d.cardKey);
  const existing = new Set((await ResultCard.find({ cardKey: { $in: keys } }).select('cardKey').lean()).map((c) => c.cardKey));
  const missing = documents.filter((d) => !existing.has(d.cardKey));
  const winners = documents.reduce((n, d) => n + d.rows.length, 0);
  console.log(`\n${documents.length} cards, ${winners} medals. ${existing.size} cards already exist and are left unchanged.`);
  if (isDryRun) return console.log(`Would create ${missing.length} private draft cards.`);

  let created = 0;
  for (const { cardKey, ...card } of missing) {
    const result = await ResultCard.updateOne({ cardKey }, { $setOnInsert: card }, { upsert: true, runValidators: true });
    created += result.upsertedCount;
  }
  const saved = await ResultCard.find({ cardKey: { $in: keys } }).select('published').lean();
  console.log(`Created ${created} private draft cards. In the database: ${saved.length} of ${documents.length}, ${saved.filter((c) => c.published).length} published.`);
}

run()
  .catch((error) => {
    console.error(`Import failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

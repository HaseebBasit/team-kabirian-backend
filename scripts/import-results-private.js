/**
 * Imports medal results from a judges' Excel sheet as PRIVATE / DRAFT result cards.
 *
 * Usage:
 *   node scripts/import-results-private.js "D:/Speed Punching Male.xlsx" --dry-run   # preview, no writes
 *   node scripts/import-results-private.js "D:/Speed Punching Male.xlsx"             # save the drafts
 *   Optional: --event=<event id> when the event cannot be told from the sheet.
 *
 * Guarantees:
 *   - Cards are always created with published: false and status: 'draft'.
 *   - One card per event + category + sub-category + pool (the key the admin editor uses). A card that
 *     already exists is never changed, so re-runs add nothing and admin edits or published cards are safe.
 *   - Only medals written in the sheet are imported. Nothing is worked out from scores; anything
 *     missing or contradictory is listed for a person to decide.
 *   - Writes to the resultcards collection only, and sends no notifications.
 */
const path = require('path');
const { pathToFileURL } = require('url');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

const mongoose = require('mongoose');
const ResultCard = require('../models/ResultCard');
const { cleanStr } = require('../utils/categoryMatcher');
const { RANKED_POSITIONS, normalizePosition, parsePool, parseScore } = require('../utils/resultPositions');
const { readXlsx } = require('./lib/readXlsx');

const args = process.argv.slice(2);
const isDryRun = args.includes('--dry-run');
const eventOption = args.find((a) => a.startsWith('--event='))?.slice('--event='.length);
const filePath = args.find((a) => !a.startsWith('--'));

// The website's own flag and city detection, so imported cards match cards made in the editor.
// It is a TypeScript file in the sibling frontend folder; Node 22.18+ loads it directly.
const COUNTRY_HELPER = path.join(__dirname, '../../frontend/utils/countryFlag.ts');

const HEADERS = {
  event: /^(event|tournament|championship)/i,
  category: /^category/i,
  subCategory: /^(sub-?\s*category|division)/i,
  pool: /^pool/i,
  athlete: /^(athlete|player)/i,
  team: /^(team name|team|club)/i,
  city: /^city/i,
  country: /^country/i,
  score: /^(score|count)/i,
  medal: /^(medal|position|result)/i,
  declaredBy: /^(declared|judge)/i,
};

const columnNumber = (letters) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);

/** Column letter of every known heading. "Team Head" is not a team name, so it is left out. */
function findColumns(headerCells) {
  const columns = {};
  for (const [column, title] of Object.entries(headerCells)) {
    if (/^team head/i.test(title)) continue;
    const field = Object.keys(HEADERS).find((key) => !columns[key] && HEADERS[key].test(title));
    if (field) columns[field] = column;
  }
  return columns;
}

const mostCommon = (values) => {
  const counts = new Map();
  values.filter(Boolean).forEach((v) => counts.set(v, (counts.get(v) || 0) + 1));
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
};

/** Rows of one tab. Blank category / division cells take the value the rest of the tab uses. */
function parseTab(tab) {
  const [header, ...body] = tab.rows;
  const columns = header ? findColumns(header.cells) : {};
  if (!columns.athlete || !columns.medal) return null; // e.g. the registration list
  const read = (row, field) => (columns[field] ? row.cells[columns[field]] || '' : '');
  const usual = {
    category: mostCommon(body.map((r) => read(r, 'category'))),
    subCategory: mostCommon(body.map((r) => read(r, 'subCategory'))),
  };

  return body
    .filter((row) => read(row, 'athlete'))
    .map((row) => {
      const flags = [];
      ['category', 'subCategory'].forEach((field) => {
        if (!read(row, field)) flags.push(`${field === 'category' ? 'category' : 'division'} was blank, "${usual[field]}" used`);
      });

      // The judges write the pool ("P1") and the medal ("GOLD") in the Medal column and the one after it.
      let poolText = read(row, 'pool');
      const medalTexts = [];
      for (const [column, value] of Object.entries(row.cells)) {
        const offset = columnNumber(column) - columnNumber(columns.medal);
        if (offset < 0 || offset > 1 || Object.values(columns).some((c) => c === column && c !== columns.medal)) continue;
        if (/^p(ool)?\s*-?\s*\d+$/i.test(value)) poolText = value;
        else medalTexts.push(value);
      }
      const medalText = medalTexts.join(' ');
      const score = parseScore(read(row, 'score'));
      if (Number.isNaN(score)) flags.push(`score "${read(row, 'score')}" is not a number`);

      return {
        tab: tab.name,
        row: row.number,
        event: read(row, 'event'),
        category: read(row, 'category') || usual.category,
        subCategory: read(row, 'subCategory') || usual.subCategory,
        pool: parsePool(poolText.replace(/^p(ool)?\s*-?\s*/i, '')),
        poolText,
        medalText,
        position: normalizePosition(medalText), // '' = no medal written, null = not a medal
        score: Number.isNaN(score) ? null : score,
        name: read(row, 'athlete'),
        team: read(row, 'team'),
        city: read(row, 'city'),
        country: read(row, 'country'),
        declaredBy: read(row, 'declaredBy'),
        flags,
      };
    });
}

/** "category|division|athlete|team" of every entry in the registration list tab, when there is one. */
function readRegistrations(tabs) {
  const keys = new Set();
  for (const tab of tabs) {
    const [header, ...body] = tab.rows;
    const columns = header ? findColumns(header.cells) : {};
    if (!columns.athlete || columns.medal) continue;
    body.forEach(({ cells }) => keys.add(entryKey(cells[columns.category], cells[columns.subCategory], cells[columns.athlete], cells[columns.team])));
  }
  return keys;
}
const entryKey = (...parts) => parts.map(cleanStr).join('|');

const describe = (r) => `${r.tab} row ${r.row}: ${r.name} (${r.team || 'no team'})`;

/** Groups medal rows into cards; anything that cannot be placed with certainty goes to `skipped`. */
function buildCards(rows, registered, detectCountry, detectCity) {
  const groups = new Map();
  const skipped = [];
  const warnings = [];

  for (const r of rows) {
    if (r.position === '' && !r.poolText) continue; // not judged, or judged without a medal: counted separately
    if (r.position === 'Participation') continue; // a card holds the four medals only
    if (r.position === '' || r.position === null) {
      skipped.push(`${describe(r)}: ${r.medalText ? `"${r.medalText}" is not a medal` : 'pool without a medal'}`);
      continue;
    }
    if (Number.isNaN(r.pool)) {
      skipped.push(`${describe(r)}: pool "${r.poolText}" is not valid`);
      continue;
    }
    const key = [cleanStr(r.category), cleanStr(r.subCategory), r.pool || 0].join('|');
    if (!groups.has(key)) groups.set(key, { category: r.category, subCategory: r.subCategory, pool: r.pool, entries: [] });
    groups.get(key).entries.push(r);
  }

  const cards = [];
  for (const group of groups.values()) {
    const label = `${group.category} / ${group.subCategory} / ${group.pool ? `Pool ${group.pool}` : 'no pool'}`;
    const repeated = RANKED_POSITIONS.filter((p) => group.entries.filter((e) => e.position === p).length > 1);
    if (repeated.length) {
      group.entries.forEach((e) => skipped.push(`${describe(e)}: ${e.position}, but ${label} has more than one ${repeated.join(' and ')}`));
      continue;
    }
    const missing = RANKED_POSITIONS.filter((p) => !group.entries.some((e) => e.position === p));
    if (missing.length) warnings.push(`${label}: no ${missing.join(', ')} in the sheet`);
    if (!group.pool) warnings.push(`${label}: medals have no pool number; saved as one card without a pool, check it before publishing`);

    const scored = RANKED_POSITIONS.flatMap((p) => group.entries.filter((e) => e.position === p && e.score !== null));
    scored.slice(1).forEach((e, i) => {
      if (e.score > scored[i].score) {
        warnings.push(`${label}: ${e.position} ${e.name} scored ${e.score}, more than ${scored[i].position} ${scored[i].name} with ${scored[i].score}`);
      }
    });

    const judges = [...new Set(group.entries.map((e) => e.declaredBy).filter(Boolean))];
    if (judges.length > 1) warnings.push(`${label}: more than one judge named (${judges.join(', ')}); the first is used`);

    const cardRows = RANKED_POSITIONS.flatMap((position) => {
      const e = group.entries.find((entry) => entry.position === position);
      if (!e) return [];
      e.flags.forEach((flag) => warnings.push(`${describe(e)}: ${flag}`));
      if (!e.team) warnings.push(`${describe(e)}: no team`);
      if (registered.size && !registered.has(entryKey(e.category, e.subCategory, e.name, e.team))) {
        warnings.push(`${describe(e)}: ${position}, but not in the registration tab under ${e.subCategory}`);
      }
      const source = { country: e.country, city: e.city, team: e.team };
      const country = detectCountry(source);
      return [{ position, name: e.name, team: e.team, city: detectCity(source), countryCode: country.code, assumed: !country.matched, score: e.score }];
    });
    cards.push({ ...group, declaredBy: judges[0] || '', rows: cardRows });
  }
  cards.sort((a, b) => a.category.localeCompare(b.category) || a.subCategory.localeCompare(b.subCategory, undefined, { numeric: true }) || (a.pool || 99) - (b.pool || 99));
  return { cards, skipped, warnings };
}

/** The event the sheet belongs to. Excel cuts tab names at 31 characters, so a tab may hold only its start. */
async function findEvent(db, tabs, rows) {
  // Read directly: loading models/Event.js changes the indexes of the events collection.
  const events = await db.collection('events').find({}, { projection: { title: 1 } }).toArray();
  if (eventOption) return events.find((e) => String(e._id) === eventOption);
  const hints = [...new Set([...rows.map((r) => r.event), ...tabs.map((t) => t.name)].map(cleanStr))].filter((h) => h.length >= 12);
  const matches = events.filter((e) => hints.some((hint) => cleanStr(e.title).startsWith(hint)));
  return matches.length === 1 ? matches[0] : undefined;
}

const list = (title, lines) => {
  console.log(`\n${title}: ${lines.length}`);
  lines.forEach((line) => console.log(`  - ${line}`));
};

async function run() {
  if (!filePath) throw new Error('Give the path of the Excel file.');
  const { detectCountry, detectCity } = await import(pathToFileURL(COUNTRY_HELPER).href);

  const tabs = readXlsx(filePath);
  const parsed = tabs.map((tab) => ({ tab, rows: parseTab(tab) }));
  const rows = parsed.flatMap((p) => p.rows || []);
  const { cards, skipped, warnings } = buildCards(rows, readRegistrations(tabs), detectCountry, detectCity);

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000, autoIndex: false });
  const db = mongoose.connection.db;
  const event = await findEvent(db, tabs, rows);
  if (!event) throw new Error('Could not tell which event this sheet belongs to. Pass --event=<event id>.');

  const categories = await db.collection('categories').find({ eventId: event._id }, { projection: { name: 1, subcategories: 1 } }).toArray();
  const ready = [];
  for (const card of cards) {
    const category = categories.find((c) => cleanStr(c.name) === cleanStr(card.category));
    const subCategory = (category?.subcategories || [])
      .map((s) => (typeof s === 'string' ? s : s?.name || ''))
      .find((s) => cleanStr(s) === cleanStr(card.subCategory));
    if (!category || !subCategory) {
      card.rows.forEach((r) => skipped.push(`${r.name}: "${card.category} / ${card.subCategory}" does not exist in this event`));
      continue;
    }
    const target = { eventId: event._id, categoryId: String(category._id), categoryName: category.name, subCategory, pool: card.pool };
    ready.push({ ...card, ...target, cardKey: ResultCard.buildCardKey(target) });
  }

  console.log(`File:  ${filePath}`);
  console.log(`Event: ${event.title}`);
  console.log(`Mode:  ${isDryRun ? 'DRY RUN (nothing is saved)' : 'SAVE AS PRIVATE DRAFTS'}\n`);
  console.table(
    parsed.map(({ tab, rows: tabRows }) =>
      tabRows
        ? {
            tab: tab.name,
            athletes: tabRows.length,
            'with score': tabRows.filter((r) => r.score !== null).length,
            'with medal': tabRows.filter((r) => r.position).length,
            cards: ready.filter((c) => c.entries[0].tab === tab.name).length,
          }
        : { tab: tab.name, athletes: Math.max(0, tab.rows.length - 1), 'with score': '-', 'with medal': '-', cards: 'registration list' }
    )
  );
  console.table(
    ready.flatMap((card) =>
      card.rows.map((r) => ({
        division: card.subCategory,
        pool: card.pool ?? '-',
        medal: r.position,
        athlete: r.name,
        team: r.team,
        city: r.city || '-',
        flag: r.countryCode + (r.assumed ? ' (assumed)' : ''),
        score: r.score ?? '-',
        'declared by': card.declaredBy || '-',
      }))
    )
  );
  list('Check before publishing', warnings);
  list('Skipped medal rows', skipped);
  list(
    'Tabs without any medal (no card made)',
    parsed.filter((p) => p.rows && !p.rows.some((r) => r.position)).map((p) => `${p.tab.name}: ${p.rows.length} athletes, ${p.rows.filter((r) => r.score !== null).length} with a score`)
  );

  const existing = new Map(
    (await ResultCard.find({ cardKey: { $in: ready.map((c) => c.cardKey) } }).select('cardKey published').lean()).map((c) => [c.cardKey, c])
  );
  if (isDryRun) {
    console.log(`\nWould create ${ready.length - existing.size} private draft cards; ${existing.size} already exist and would be left unchanged.`);
    return;
  }

  let created = 0;
  for (const card of ready) {
    const { cardKey, eventId, categoryId, categoryName, subCategory, pool, declaredBy } = card;
    const result = await ResultCard.updateOne(
      { cardKey },
      {
        $setOnInsert: {
          eventId,
          categoryId,
          categoryName,
          subCategory,
          pool,
          declaredBy,
          rows: card.rows.map(({ position, name, team, city, countryCode, score }) => ({ position, name, team, city, countryCode, score })),
          published: false,
          status: 'draft',
        },
      },
      { upsert: true, runValidators: true }
    );
    created += result.upsertedCount;
  }
  console.log(`\nCreated ${created} private draft cards; ${ready.length - created} already existed and were left unchanged.`);

  const saved = await ResultCard.find({ cardKey: { $in: ready.map((c) => c.cardKey) } }).select('published status').lean();
  console.log(`In the database: ${saved.length} of ${ready.length} cards, ${saved.filter((c) => c.published).length} published.`);
}

run()
  .catch((error) => {
    console.error(`Import failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

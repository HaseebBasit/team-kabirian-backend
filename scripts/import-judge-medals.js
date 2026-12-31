/**
 * Saves the medals of the judges' Excel sheets as PRIVATE draft result cards, one card per poll.
 *
 * Usage:
 *   node scripts/import-judge-medals.js "<sheet.xlsx>" ["<sheet.xlsx>" ...] --dry-run   # preview, no writes
 *   node scripts/import-judge-medals.js "<sheet.xlsx>" ["<sheet.xlsx>" ...]             # save the drafts
 *   --polls="SK FEMALE U7:8,SP MALE U5:6"   number of polls for tabs the judges gave no medals
 *
 * Category and division are read from the rows of each tab.
 * - Tabs with medals keep the judges' medals and polls. Medals written without a poll number continue in the
 *   next polls (the judges did this themselves, e.g. Breaking Female Under 10, P7).
 * - Tabs with scores but no medals are ranked: best scores first, Gold for P1..Pn, then Silver, 1st Bronze and
 *   2nd Bronze. One poll per 5 scored athletes, 8 at most: the average of the tabs the judges finished.
 * - Tabs whose scoring has not been finished are skipped.
 * - Scores are never stored or printed. A card or winner already saved is left exactly as it is, so re-runs
 *   are safe. Writes to the resultcards collection only, always with published: false.
 */
const path = require('path');
const { pathToFileURL } = require('url');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

const mongoose = require('mongoose');
const ResultCard = require('../models/ResultCard');
const { cleanStr } = require('../utils/categoryMatcher');
const { MAX_POOLS, RANKED_POSITIONS, parsePool } = require('../utils/resultPositions');
const { teamKey } = require('../utils/teamKey');
const { readXlsx } = require('./lib/readXlsx');

const isDryRun = process.argv.includes('--dry-run');
const filePaths = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const pollCounts = new Map(
  (process.argv.find((a) => a.startsWith('--polls=')) || '')
    .slice('--polls='.length)
    .split(',')
    .filter(Boolean)
    .map((item) => [item.slice(0, item.lastIndexOf(':')).trim(), Number(item.slice(item.lastIndexOf(':') + 1))])
);

const ATHLETES_PER_POLL = 5;
const MAX_RANKED_POLLS = 8;
// Below this share of scored athletes the judges are still working on the tab.
const FINISHED_SHARE = 0.75;

// The website's own flag and city detection (TypeScript; Node 22.18+ loads it directly).
const COUNTRY_HELPER = path.join(__dirname, '../../frontend/utils/countryFlag.ts');

const POLL_LABEL = /^p(?:ool|oll)?\s*-?\s*(\d+)$/i;
const EITHER_BRONZE = 'Bronze';
const MEDALS = [
  [/^(g|gold)$/i, 'Gold'],
  [/^(s|silver)$/i, 'Silver'],
  [/^(1b|1st\s*bronze)$/i, '1st Bronze'],
  [/^(2b|2nd\s*bronze)$/i, '2nd Bronze'],
  [/^(b|bronze)$/i, EITHER_BRONZE],
];
const columnNumber = (letters) => [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
const mostCommon = (values) => {
  const counts = new Map();
  values.filter(Boolean).forEach((value) => counts.set(value, (counts.get(value) || 0) + 1));
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
};

/** One division tab: { tab, category, division, athletes }, or null for the registration list. */
function readTab({ name, rows }) {
  const [header, ...body] = rows;
  const titles = header?.cells || {};
  const find = (pattern) => Object.keys(titles).find((column) => pattern.test(titles[column]));
  const columns = { category: find(/^category/i), division: find(/^subcategory/i), team: find(/^team name/i), athlete: find(/^athlete/i), score: find(/^(score|count)$/i) };
  if (!columns.score) return null;
  if (Object.values(columns).some((column) => !column)) throw new Error(`Tab "${name}" misses a column.`);

  const athletes = [];
  const notes = [];
  for (const { number, cells } of body) {
    // The judges write the poll and the medal in the columns after the score, in either order.
    const marks = Object.keys(cells)
      .filter((column) => columnNumber(column) > columnNumber(columns.score))
      .map((column) => cells[column]);
    if (!cells[columns.athlete]) {
      if (marks.length) notes.push({ row: number, note: `"${marks.join(' ')}" without an athlete, not imported` });
      continue;
    }
    const athlete = {
      row: number,
      name: cells[columns.athlete],
      team: cells[columns.team] || '',
      score: Number.parseFloat(cells[columns.score]) || 0,
      poll: null,
      medal: null,
    };
    for (const mark of marks) {
      const medal = MEDALS.find(([pattern]) => pattern.test(mark))?.[1];
      if (medal) athlete.medal = medal;
      else if (POLL_LABEL.test(mark)) athlete.poll = parsePool(mark.match(POLL_LABEL)[1]);
      else if (!/^p(articipation)?$/i.test(mark)) notes.push({ row: number, athlete: athlete.name, note: `marked "${mark}", not imported` });
    }
    if (Number.isNaN(athlete.poll)) throw new Error(`Tab "${name}", row ${number}: poll numbers go up to ${MAX_POOLS}.`);
    athletes.push(athlete);
  }
  return {
    tab: name.trim(),
    category: mostCommon(body.map(({ cells }) => cells[columns.category])),
    division: mostCommon(body.map(({ cells }) => cells[columns.division])),
    athletes,
    notes,
  };
}

/** Places the medals of a judged tab: Map(poll or null -> Map(position -> athlete)). */
function placeJudgedMedals({ athletes, notes }) {
  const polls = new Map();
  const open = (poll) => {
    if (!polls.has(poll)) polls.set(poll, new Map());
    return polls.get(poll);
  };
  const note = (a, text) => notes.push({ row: a.row, athlete: a.name, note: text });
  const withoutPoll = [];

  athletes.filter((a) => a.poll && a.medal && a.medal !== EITHER_BRONZE).forEach((a) => {
    if (open(a.poll).has(a.medal)) {
      note(a, `second ${a.medal} in P${a.poll}, moved on to the next poll`);
      withoutPoll.push(a);
    } else open(a.poll).set(a.medal, a);
  });
  // "B" alone: the better score gets the 1st Bronze.
  athletes.filter((a) => a.medal === EITHER_BRONZE).sort((a, b) => b.score - a.score).forEach((a) => {
    const poll = a.poll || 1;
    const medal = ['1st Bronze', '2nd Bronze'].find((m) => !open(poll).has(m));
    if (!medal) return note(a, `third Bronze in P${poll}, not imported`);
    const rival = open(poll).get('1st Bronze');
    if (medal === '2nd Bronze' && rival.score === a.score) note(a, `same score as ${rival.name} in P${poll}: 1st and 2nd Bronze by sheet order, please check`);
    open(poll).set(medal, a);
  });
  athletes.filter((a) => a.poll && !a.medal).forEach((a) => {
    const free = RANKED_POSITIONS.filter((m) => !open(a.poll).has(m));
    if (free.length !== 1) return note(a, `P${a.poll} without a medal, not imported`);
    open(a.poll).set(free[0], a);
    note(a, `P${a.poll} without a medal: given its open ${free[0]}, please check`);
  });

  withoutPoll.push(...athletes.filter((a) => !a.poll && a.medal && a.medal !== EITHER_BRONZE));
  const hasPolls = polls.size > 0;
  const isSingleSet = !hasPolls && new Set(withoutPoll.map((a) => a.medal)).size === withoutPoll.length;
  const last = Math.max(0, ...polls.keys());
  const used = {};
  withoutPoll.sort((a, b) => a.row - b.row).forEach((a) => {
    used[a.medal] = (used[a.medal] || 0) + 1;
    const poll = isSingleSet ? null : last + used[a.medal];
    open(poll).set(a.medal, a);
    if (hasPolls || used[a.medal] > 1) note(a, `${a.medal} without a poll number: put in P${poll}`);
  });
  return polls;
}

/** Gives medals by score to a tab without any; equal scores keep the order of the sheet. */
function rankByScore({ tab, athletes, notes }) {
  const ranked = athletes.filter((a) => a.score > 0).sort((a, b) => b.score - a.score);
  const pollCount = pollCounts.get(tab) || Math.min(MAX_RANKED_POLLS, Math.max(1, Math.round(ranked.length / ATHLETES_PER_POLL)));
  if (!Number.isInteger(pollCount) || pollCount < 1 || pollCount > MAX_POOLS) throw new Error(`--polls: "${tab}" needs 1 to ${MAX_POOLS} polls.`);

  const polls = new Map();
  ranked.slice(0, pollCount * RANKED_POSITIONS.length).forEach((a, i) => {
    const poll = pollCount === 1 ? null : (i % pollCount) + 1;
    if (!polls.has(poll)) polls.set(poll, new Map());
    polls.get(poll).set(RANKED_POSITIONS[Math.floor(i / pollCount)], a);
  });
  RANKED_POSITIONS.forEach((position, i) => {
    const [lastIn, firstOut] = [ranked[(i + 1) * pollCount - 1], ranked[(i + 1) * pollCount]];
    if (!firstOut || lastIn.score !== firstOut.score) return;
    const next = RANKED_POSITIONS[i + 1] || 'no medal';
    notes.push({ row: firstOut.row, athlete: firstOut.name, note: `same score as ${lastIn.name} (row ${lastIn.row}, ${position}) but gets ${next}, please check` });
  });
  return polls;
}

async function run() {
  if (!filePaths.length) throw new Error('Give the path of at least one Excel file.');
  const { detectCountry, detectCity } = await import(pathToFileURL(COUNTRY_HELPER).href);

  const tabs = filePaths.flatMap((file) =>
    readXlsx(file).map(readTab).filter(Boolean).map((tab) => ({ ...tab, file: path.basename(file) }))
  );
  for (const name of pollCounts.keys()) {
    if (!tabs.some(({ tab }) => tab === name)) throw new Error(`--polls: there is no tab "${name}".`);
  }

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000, autoIndex: false });
  const db = mongoose.connection.db;
  // Read directly: loading models/Event.js changes the indexes of the events collection.
  const [categories, existing, profiles, allRegistrations] = await Promise.all([
    db.collection('categories').find({}, { projection: { name: 1, eventId: 1, subcategories: 1 } }).toArray(),
    ResultCard.find({}).lean(),
    db.collection('teamprofiles').find({}).toArray(),
    db.collection('registrations')
      .find({}, { projection: { teamName: 1, coachName: 1, registrationStatus: 1, 'athletes.name': 1 } })
      .toArray(),
  ]);
  const profileOf = new Map(profiles.map((p) => [p.teamKey, p]));
  const registrations = allRegistrations.filter((r) => r.registrationStatus === 'approved');
  const registeredName = new Map(registrations.map((r) => [teamKey(r.teamName), r.teamName.replace(/\s+/g, ' ').trim()]));
  const approvedTeams = (matches) => [...new Set(registrations.filter(matches).map((r) => teamKey(r.teamName)))];

  /** Approved teams a name without an approved registration may stand for, from the surest guess to the weakest. */
  const guessTeam = (athlete) => {
    const written = teamKey(athlete.team);
    const inFull = teamKey(athlete.team.replace(/\btkd\b/gi, 'Taekwondo'));
    // The same club may have registered twice with another spelling, one of them rejected.
    const coaches = new Set(allRegistrations.filter((r) => teamKey(r.teamName) === written).map((r) => teamKey(r.coachName)));
    return [
      registeredName.has(inFull) ? [inFull] : [],
      approvedTeams((r) => coaches.has(teamKey(r.coachName))),
      approvedTeams((r) => (r.athletes || []).some((a) => teamKey(a.name) === teamKey(athlete.name))),
    ].find((teams) => teams.length === 1)?.[0];
  };

  /** The team as registered, so that one club does not get two lines in the medal table. */
  const officialTeam = (athlete, notes) => {
    const known = registeredName.get(teamKey(athlete.team));
    if (known) return known;
    const team = registeredName.get(guessTeam(athlete)) || athlete.team;
    notes.push({
      row: athlete.row,
      athlete: athlete.name,
      note: `team "${athlete.team}" has no approved registration${team === athlete.team ? ', name kept: please check' : `: saved as "${team}"`}`,
    });
    return team;
  };

  const documents = [];
  const summary = [];
  const skippedTabs = [];
  const allNotes = [];
  for (const source of tabs) {
    const { file, tab, athletes, notes } = source;
    const matching = categories.filter((c) => cleanStr(c.name) === cleanStr(source.category));
    if (matching.length !== 1) throw new Error(`Tab "${tab}": expected one "${source.category}" category, found ${matching.length}.`);
    const [category] = matching;
    const names = (category.subcategories || []).map((s) => (typeof s === 'string' ? s : s?.name || ''));
    const subCategory = names.find((d) => cleanStr(d) === cleanStr(source.division));
    const division = subCategory || source.division;
    const savedHere = existing.filter((c) => c.categoryId === String(category._id) && cleanStr(c.subCategory) === cleanStr(division));

    const scored = athletes.filter((a) => a.score > 0).length;
    const isJudged = athletes.some((a) => a.medal);
    let reason = '';
    if (!isJudged && scored < athletes.length * FINISHED_SHARE) reason = `no medals, ${scored} of ${athletes.length} athletes scored`;
    else if (!isJudged && savedHere.length) reason = `already has ${savedHere.length} cards`;
    if (reason) {
      skippedTabs.push({ File: file, Tab: tab, Reason: reason });
      continue;
    }
    if (!subCategory) notes.push({ note: `"${division}" is not a division of ${category.name} on the website: its cards appear under "All Athletes"` });

    if (!isJudged && scored < athletes.length) notes.push({ note: `${athletes.length - scored} of ${athletes.length} athletes have no score and were left out` });
    const polls = isJudged ? placeJudgedMedals(source) : rankByScore(source);
    const isSaved = (row) =>
      savedHere.some((c) => c.rows.some((r) => r.position === row.position && teamKey(r.name) === teamKey(row.name) && teamKey(r.team) === teamKey(row.team)));
    let created = 0;
    let incomplete = 0;
    for (const [pool, winners] of [...polls].sort((a, b) => (a[0] || 0) - (b[0] || 0))) {
      const rows = RANKED_POSITIONS.filter((p) => winners.has(p)).map((position) => {
        const athlete = winners.get(position);
        const team = officialTeam(athlete, notes);
        const profile = profileOf.get(teamKey(team));
        return {
          position,
          name: athlete.name,
          team,
          city: profile?.teamCity || detectCity({ team }),
          countryCode: profile?.countryCode || detectCountry({ team }).code,
        };
      });
      // Must stay identical to the key built in controllers/resultCardController.js.
      const cardKey = [String(category.eventId).toLowerCase(), String(category._id), cleanStr(division), pool || 0].join('|');
      const label = pool ? `P${pool}` : 'the card without a poll';
      if (savedHere.some((c) => c.cardKey === cardKey)) {
        const changed = rows.filter((row) => !isSaved(row));
        if (changed.length) notes.push({ note: `${label} is already saved and left as it is, but the sheet now has ${changed.map((r) => `${r.position}: ${r.name}`).join(', ')}` });
        continue;
      }
      if (rows.every(isSaved)) {
        notes.push({ note: `${label}: these winners are already on a saved card, not added again` });
        continue;
      }
      created += 1;
      if (rows.length < RANKED_POSITIONS.length) incomplete += 1;
      documents.push({
        cardKey,
        eventId: category.eventId,
        categoryId: String(category._id),
        categoryName: category.name,
        subCategory: division,
        pool,
        declaredBy: '',
        rows,
        published: false,
      });
    }
    summary.push({
      Category: category.name,
      Division: division,
      Medals: isJudged ? 'by the judges' : 'BY SCORE',
      'New cards': created,
      Incomplete: incomplete,
      'Saved before': savedHere.length,
    });
    allNotes.push(...notes.map((n) => ({ Tab: `${category.name} ${division}`, Row: n.row || '', Athlete: n.athlete || '', Note: n.note })));
  }

  console.log(isDryRun ? 'DRY RUN (nothing is saved)' : 'SAVING AS PRIVATE DRAFTS');
  console.table(
    documents.flatMap((card) =>
      card.rows.map((r) => ({
        Card: `${card.categoryName} ${card.subCategory} ${card.pool ? `P${card.pool}` : '(one poll)'}`,
        Position: r.position,
        Athlete: r.name,
        Team: r.team,
        City: r.city || '-',
        Flag: r.countryCode,
      }))
    )
  );
  console.table(summary);
  console.log('Please check:');
  allNotes.forEach((n) => console.log(`  ${n.Tab}${n.Row ? `, row ${n.Row}` : ''}${n.Athlete ? `, ${n.Athlete}` : ''}: ${n.Note}`));
  console.log('Skipped tabs:');
  console.table(skippedTabs);
  const medals = documents.reduce((n, d) => n + d.rows.length, 0);
  console.log(`${isDryRun ? 'Would create' : 'Creating'} ${documents.length} private draft cards with ${medals} medals.`);
  if (isDryRun || !documents.length) return;

  let created = 0;
  for (const { cardKey, ...card } of documents) {
    const result = await ResultCard.updateOne({ cardKey }, { $setOnInsert: card }, { upsert: true, runValidators: true });
    created += result.upsertedCount;
  }
  const saved = await ResultCard.find({ cardKey: { $in: documents.map((d) => d.cardKey) } }).select('published').lean();
  console.log(`Created ${created}. In the database: ${saved.length} of ${documents.length}, ${saved.filter((c) => c.published).length} published.`);
}

run()
  .catch((error) => {
    console.error(`Import failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

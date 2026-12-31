/**
 * Saves the city (and flag) of every team from an Excel sheet and fills it in on existing records.
 *
 * Usage:
 *   node scripts/import-team-cities.js "<path to xlsx>" --dry-run   # preview, no writes
 *   node scripts/import-team-cities.js "<path to xlsx>"             # save
 *
 * - The sheet needs a "Team" or "Club" column. The city is the "City" column, or else a column without a
 *   heading. A "Country" column is used when there is one.
 * - Teams are matched whatever their capitals, spaces or punctuation (utils/teamKey.js).
 * - Writes: teamprofiles (one per team in the sheet), registrations (teamCity, countryCode) and the rows of
 *   result cards. A city typed by hand on a card is kept and listed. Re-runs are safe.
 * - Teams without a city in the sheet get the place their own name mentions, as the card editor does.
 */
const path = require('path');
const { pathToFileURL } = require('url');
require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });

const mongoose = require('mongoose');
const TeamProfile = require('../models/TeamProfile');
const { teamKey } = require('../utils/teamKey');
const { readXlsx } = require('./lib/readXlsx');

const isDryRun = process.argv.includes('--dry-run');
const filePath = process.argv.slice(2).find((a) => !a.startsWith('--'));

// The website's own flag and city detection (TypeScript; Node 22.18+ loads it directly).
const COUNTRY_HELPER = path.join(__dirname, '../../frontend/utils/countryFlag.ts');

/** Rows of the first tab that has a team column: [{ row, team, city, country }]. */
function readTeams(tabs) {
  for (const tab of tabs) {
    const [header, ...body] = tab.rows;
    const titles = header?.cells || {};
    const find = (pattern) => Object.keys(titles).find((column) => pattern.test(titles[column]));
    const team = find(/\b(team|club)\b/i);
    if (!team) continue;
    const untitled = [...new Set(body.flatMap(({ cells }) => Object.keys(cells)))].filter((column) => !titles[column]);
    const city = find(/\bcity\b/i) || (untitled.length === 1 ? untitled[0] : undefined);
    if (!city) throw new Error(`Tab "${tab.name}" has no City column.`);
    const country = find(/\bcountry\b/i);
    return body
      .filter(({ cells }) => cells[team])
      .map(({ number, cells }) => ({ row: number, team: cells[team], city: cells[city] || '', country: cells[country] || '' }));
  }
  throw new Error('No tab with a Team or Club column was found.');
}

const list = (title, lines) => {
  console.log(`\n${title}: ${lines.length}`);
  lines.forEach((line) => console.log(`  ${line}`));
};

async function run() {
  if (!filePath) throw new Error('Give the path of the Excel file.');
  const { canonicalCity, detectCity, detectCountry } = await import(pathToFileURL(COUNTRY_HELPER).href);

  const profiles = new Map();
  const conflicts = [];
  const respelled = [];
  const withoutCity = [];
  const otherPlace = [];
  for (const { row, team, city: written, country } of readTeams(readXlsx(filePath))) {
    const key = teamKey(team);
    const inName = detectCity({ team });
    const city = canonicalCity(written) || inName;
    const { code, matched } = detectCountry({ country, city, team });
    const known = profiles.get(key);
    if (known) {
      if (known.teamCity !== city) conflicts.push(`row ${row} "${team}": ${city || 'no city'}, but row ${known.row} says ${known.teamCity || 'no city'} (kept)`);
      continue;
    }
    profiles.set(key, { row, teamKey: key, teamName: team, teamCity: city, countryCode: code });
    if (!written) withoutCity.push(`"${team}" -> ${city ? `"${city}" from its name` : 'left empty'}, flag ${code}${matched ? '' : ' (assumed)'}`);
    else if (canonicalCity(written) !== written) respelled.push(`"${written}" -> "${city}" (${team})`);
    if (written && inName && inName !== city) otherPlace.push(`"${team}": the sheet says ${city} (used), its name says ${inName}`);
  }

  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000, autoIndex: false });
  const db = mongoose.connection.db;
  const [registrations, cards, savedProfiles] = await Promise.all([
    db.collection('registrations')
      .find({}, { projection: { teamName: 1, registrationStatus: 1, teamCity: 1, countryCode: 1 } })
      .toArray(),
    db.collection('resultcards').find({}).toArray(),
    db.collection('teamprofiles').find({}).toArray(),
  ]);

  // Registrations
  const registrationWrites = registrations.flatMap(({ _id, teamName, teamCity, countryCode }) => {
    const profile = profiles.get(teamKey(teamName));
    if (!profile || (teamCity === profile.teamCity && countryCode === profile.countryCode)) return [];
    return [{ updateOne: { filter: { _id }, update: { $set: { teamCity: profile.teamCity, countryCode: profile.countryCode } } } }];
  });

  // Result cards: replace an empty or automatically detected city, never one typed by hand.
  const keptByHand = [];
  const cardWrites = cards.flatMap((card) => {
    let changed = false;
    const rows = card.rows.map((row) => {
      const profile = profiles.get(teamKey(row.team));
      if (!profile?.teamCity || row.city === profile.teamCity) return row;
      if (row.city && row.city !== detectCity({ team: row.team })) {
        const place = [card.categoryName, card.subCategory, card.pool && `Poll ${card.pool}`].filter(Boolean).join(' / ');
        keptByHand.push(`${place}, ${row.position}: "${row.city}" (the list says "${profile.teamCity}")`);
        return row;
      }
      changed = true;
      const isAutomaticFlag = !row.countryCode || row.countryCode === detectCountry({ team: row.team }).code;
      return { ...row, city: profile.teamCity, countryCode: isAutomaticFlag ? profile.countryCode : row.countryCode };
    });
    // The date in the filter skips a card that an admin saves while this script runs.
    return changed
      ? [{ updateOne: { filter: { _id: card._id, updatedAt: card.updatedAt }, update: { $set: { rows, updatedAt: new Date() } } } }]
      : [];
  });

  // Names on the website that the sheet does not have, and the other way round.
  const websiteTeams = new Map();
  for (const [name, status] of [
    ...registrations.map((r) => [r.teamName, r.registrationStatus]),
    ...cards.flatMap((card) => card.rows.map((row) => [row.team, 'on a result card'])),
  ]) {
    const key = teamKey(name);
    if (!key) continue;
    if (!websiteTeams.has(key)) websiteTeams.set(key, { name, statuses: new Set() });
    websiteTeams.get(key).statuses.add(status);
  }
  const missingInSheet = [...websiteTeams].filter(([key]) => !profiles.has(key));
  const missingOnWebsite = [...profiles.values()].filter(({ teamKey: key }) => !websiteTeams.has(key));

  console.log(isDryRun ? 'DRY RUN (nothing is saved)' : 'SAVING');
  console.table([...profiles.values()].map((p) => ({ Team: p.teamName, City: p.teamCity || '-', Flag: p.countryCode })));
  list('Website teams NOT in the sheet (no city saved)', missingInSheet.map(([, t]) => `"${t.name}" (${[...t.statuses].join(', ')}), name says: ${detectCity({ team: t.name }) || '-'}`));
  list('Sheet teams not on the website', missingOnWebsite.map((p) => `"${p.teamName}"`));
  list('No city in the sheet', withoutCity);
  list('Spelling corrected', respelled);
  list('Sheet and team name disagree', otherPlace);
  list('Same team twice in the sheet with different cities', conflicts);
  list('Cities typed by hand on cards, kept', keptByHand);

  const saved = new Map(savedProfiles.map((p) => [p.teamKey, p]));
  const profileWrites = [...profiles.values()]
    .filter((p) => ['teamName', 'teamCity', 'countryCode'].some((field) => saved.get(p.teamKey)?.[field] !== p[field]))
    .map(({ row: _row, teamKey: key, ...fields }) => ({
      updateOne: { filter: { teamKey: key }, update: { $set: fields }, upsert: true },
    }));
  const live = cardWrites.filter(({ updateOne }) => cards.find((c) => c._id === updateOne.filter._id).published).length;
  console.log(
    `\n${isDryRun ? 'Would save' : 'Saving'}: ${profileWrites.length} team profiles, ${registrationWrites.length} of ${registrations.length} registrations, ` +
      `${cardWrites.length} of ${cards.length} result cards (${live} of them live).`
  );
  if (isDryRun) return;

  if (profileWrites.length) {
    await TeamProfile.createIndexes();
    await TeamProfile.bulkWrite(profileWrites);
  }
  const registrationResult = registrationWrites.length ? await db.collection('registrations').bulkWrite(registrationWrites) : null;
  const cardResult = cardWrites.length ? await db.collection('resultcards').bulkWrite(cardWrites) : null;
  console.log(`Saved. Registrations changed: ${registrationResult?.modifiedCount ?? 0}. Result cards changed: ${cardResult?.modifiedCount ?? 0}.`);
  if (cardResult && cardResult.modifiedCount < cardWrites.length) console.log('Some cards were edited meanwhile: run the script again for those.');
}

run()
  .catch((error) => {
    console.error(`Import failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

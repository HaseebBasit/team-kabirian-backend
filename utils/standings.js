const { RANKED_POSITIONS } = require('./resultPositions');
const { teamKey } = require('./teamKey');

const MEDAL_FIELDS = { Gold: 'gold', Silver: 'silver', '1st Bronze': 'bronze1', '2nd Bronze': 'bronze2' };
const POINTS = { Gold: 5, Silver: 3, '1st Bronze': 2, '2nd Bronze': 1 };

const compareMedals = (a, b) =>
  b.gold - a.gold || b.silver - a.silver || b.bronze1 - a.bronze1 || b.bronze2 - a.bronze2;
// Equal points are decided by medals. With equal medals the points are always equal too.
const COMPARE = { medals: compareMedals, points: (a, b) => b.points - a.points || compareMedals(a, b) };

const mostCommon = (counts) => [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
const count = (counts, value) => value && counts.set(value, (counts.get(value) || 0) + 1);

/**
 * Medal table of result cards. Teams with exactly the same medals share a rank (1, 2, 2, 4) and are marked
 * `tied`. City and flag come from the team's profile, else from what its own cards say most often.
 * Returns { standings, medalsWithoutTeam }.
 */
function computeStandings(cards, profiles = [], rankBy = 'medals') {
  const profileOf = new Map(profiles.map((p) => [p.teamKey, p]));
  const teams = new Map();
  let medalsWithoutTeam = 0;

  for (const row of cards.flatMap((card) => card.rows || [])) {
    if (!RANKED_POSITIONS.includes(row.position)) continue;
    const key = teamKey(row.team);
    if (!key) {
      medalsWithoutTeam += 1;
      continue;
    }
    if (!teams.has(key)) {
      teams.set(key, {
        medals: { gold: 0, silver: 0, bronze1: 0, bronze2: 0, total: 0, points: 0 },
        names: new Map(),
        cities: new Map(),
        countries: new Map(),
      });
    }
    const team = teams.get(key);
    team.medals[MEDAL_FIELDS[row.position]] += 1;
    team.medals.total += 1;
    team.medals.points += POINTS[row.position];
    count(team.names, row.team);
    count(team.cities, row.city);
    count(team.countries, row.countryCode);
  }

  const compare = COMPARE[rankBy] || COMPARE.medals;
  const standings = [...teams]
    .map(([key, { medals, names, cities, countries }]) => {
      const profile = profileOf.get(key);
      const teamName = profile?.teamName || mostCommon(names);
      return {
        teamKey: key,
        teamName,
        displayName: profile?.displayName || teamName,
        city: profile?.teamCity || mostCommon(cities),
        countryCode: profile?.countryCode || mostCommon(countries) || 'pk',
        ...medals,
      };
    })
    .sort((a, b) => compare(a, b) || a.displayName.localeCompare(b.displayName));

  standings.forEach((team, i) => {
    const sameAsPrevious = i > 0 && compare(standings[i - 1], team) === 0;
    team.rank = sameAsPrevious ? standings[i - 1].rank : i + 1;
    team.tied = sameAsPrevious;
    if (sameAsPrevious) standings[i - 1].tied = true;
  });
  return { standings, medalsWithoutTeam };
}

const PODIUM_SIZE = 3;

/**
 * Teams on the podium, in place order: overrides first, the other places in ranking order. An override for
 * a team without medals is ignored. With overrides the table is re-ranked so that it agrees with the podium.
 * Returns { podium: [{ place, manual, ...team }], standings }.
 */
function resolvePodium(standings, { overrides = [] } = {}) {
  const byKey = new Map(standings.map((team) => [team.teamKey, team]));
  const manual = new Map();
  for (const { place, teamKey: key } of overrides) {
    if (place <= PODIUM_SIZE && byKey.has(key)) manual.set(place, byKey.get(key));
  }
  const taken = new Set([...manual.values()].map((team) => team.teamKey));
  const automatic = standings.filter((team) => !taken.has(team.teamKey));

  const podium = [];
  for (let place = 1; place <= PODIUM_SIZE; place++) {
    const team = manual.get(place) || automatic.shift();
    if (team) podium.push({ ...team, place, manual: manual.has(place) });
  }
  if (manual.size === 0) return { podium, standings };

  const top = podium.map(({ place, manual: _manual, ...team }) => ({ ...team, rank: place, tied: false }));
  const rest = automatic.map((team, i) => ({ ...team, rank: top.length + i + 1 }));
  rest.forEach((team, i) => {
    // Teams that shared a rank still share it, unless their partner moved to the podium.
    const sameAsPrevious = i > 0 && automatic[i - 1].rank === automatic[i].rank;
    const sameAsNext = i < rest.length - 1 && automatic[i + 1].rank === automatic[i].rank;
    if (sameAsPrevious) team.rank = rest[i - 1].rank;
    team.tied = sameAsPrevious || sameAsNext;
  });
  return { podium, standings: [...top, ...rest] };
}

module.exports = { PODIUM_SIZE, computeStandings, resolvePodium };

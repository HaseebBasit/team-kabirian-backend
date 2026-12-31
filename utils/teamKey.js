/**
 * Identity of a team name: ignores case, accents, spaces and punctuation, so "Big Foot  Taekwondo club"
 * and "big foot taekwondo Club" are one team. Letters of every script are kept.
 */
const teamKey = (name) =>
  String(name ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

module.exports = { teamKey };

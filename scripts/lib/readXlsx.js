const fs = require('fs');
const zlib = require('zlib');

/**
 * Minimal read-only .xlsx reader (values only) for the import scripts, so the server needs no
 * spreadsheet dependency. Returns [{ name, hidden, rows: [{ number, hidden, cells: { A: 'text' } }] }].
 */

/** Files of a zip archive, by name, read through its central directory. */
function unzip(buffer) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Not an .xlsx file (no zip directory found).');
  const files = new Map();
  let at = buffer.readUInt32LE(end + 16);
  for (let i = buffer.readUInt16LE(end + 10); i > 0; i--) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('Damaged .xlsx file.');
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    files.set(name, () => {
      const raw = buffer.subarray(start, start + size);
      if (method === 0) return raw.toString('utf8');
      if (method === 8) return zlib.inflateRawSync(raw).toString('utf8');
      throw new Error(`Unsupported compression in ${name}.`);
    });
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return files;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) =>
  text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, body) => {
    if (body[0] !== '#') return ENTITIES[body] ?? whole;
    return String.fromCodePoint(/^#x/i.test(body) ? parseInt(body.slice(2), 16) : Number(body.slice(1)));
  });

const attribute = (tag, name) => {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return match ? decode(match[1]) : undefined;
};

/** All <t> text of a string item, without phonetic hints. */
const richText = (xml) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join('');

function readSheet(xml, sharedStrings) {
  const rows = [];
  for (const [, rowTag, body = ''] of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const cells = {};
    for (const [, cellTag, content = ''] of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const type = attribute(cellTag, 't');
      const raw = content.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1];
      let value = '';
      if (type === 'inlineStr') value = richText(content);
      else if (raw !== undefined) value = type === 's' ? sharedStrings[Number(raw)] ?? '' : decode(raw);
      value = value.replace(/\s+/g, ' ').trim();
      if (value) cells[attribute(cellTag, 'r').replace(/\d+/g, '')] = value;
    }
    if (Object.keys(cells).length) {
      rows.push({ number: Number(attribute(rowTag, 'r')), hidden: attribute(rowTag, 'hidden') === '1', cells });
    }
  }
  return rows;
}

function readXlsx(filePath) {
  const files = unzip(fs.readFileSync(filePath));
  const read = (name) => files.get(name)?.() ?? '';
  const sharedStrings = [...read('xl/sharedStrings.xml').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => richText(m[1] || ''));
  const targets = new Map(
    [...read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)>/g)].map(([, tag]) => [attribute(tag, 'Id'), attribute(tag, 'Target')])
  );
  return [...read('xl/workbook.xml').matchAll(/<sheet\b([^>]*)>/g)].map(([, tag]) => {
    const target = targets.get(attribute(tag, 'r:id')) || '';
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    if (!files.has(path)) throw new Error(`Sheet "${attribute(tag, 'name')}" is missing from the file.`);
    return {
      name: attribute(tag, 'name'),
      hidden: (attribute(tag, 'state') || 'visible') !== 'visible',
      rows: readSheet(read(path), sharedStrings),
    };
  });
}

module.exports = { readXlsx };

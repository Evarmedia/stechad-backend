// The text of a PDF made by pdfkit, page by page. Embedded fonts hold glyph numbers, which each font's own
// ToUnicode table turns back into letters.
const { inflateSync } = require('node:zlib');
module.exports = function pdfPages(file) {
  const raw = file.toString('latin1');
  const objects = new Map([...raw.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)].map(([, id, body]) => [id, body]));
  const stream = (body) => inflateSync(Buffer.from(/stream\r?\n([\s\S]*?)\r?\nendstream/.exec(body)[1], 'latin1')).toString('latin1');
  const letters = (id) => {
    const map = new Map();
    for (const [, from, , list] of stream(objects.get(id)).matchAll(/<([0-9a-f]+)> <([0-9a-f]+)> \[([^\]]*)\]/g)) {
      [...list.matchAll(/<([0-9a-f ]*)>/g)].forEach(([, hex], index) => map.set(parseInt(from, 16) + index, Buffer.from(hex.replaceAll(' ', ''), 'hex').swap16().toString('utf16le')));
    }
    return map;
  };
  const fonts = new Map([...raw.matchAll(/\/(F\d+) (\d+) 0 R/g)].map(([, name, id]) => [name, letters(/\/ToUnicode (\d+) 0 R/.exec(objects.get(id))[1])]));
  return [...objects.values()].filter((body) => /\/Type \/Page\n/.test(body)).map((page) => {
    let font; const lines = [];
    for (const [, name, line] of stream(objects.get(/\/Contents (\d+) 0 R/.exec(page)[1])).matchAll(/\/(F\d+) [\d.]+ Tf|\[([^\]]*)\] TJ/g)) {
      if (name) font = fonts.get(name);
      else lines.push([...line.matchAll(/<([0-9a-f]*)>/g)].map(([, hex]) => hex).join('').match(/.{4}/g).map((glyph) => font.get(parseInt(glyph, 16))).join(''));
    }
    return lines.join('\n');
  });
};

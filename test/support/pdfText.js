// The text of a PDF made by pdfkit, page by page: its content streams hold each piece of text as hex.
const { inflateSync } = require('node:zlib');
module.exports = function pdfPages(file) {
  const raw = file.toString('latin1');
  return [...raw.matchAll(/\/FlateDecode[^>]*>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map(([, stream]) => inflateSync(Buffer.from(stream, 'latin1')).toString('latin1'))
    .filter((content) => content.includes(' TJ'))
    .map((content) => [...content.matchAll(/\[([^\]]*)\] TJ/g)].map(([, line]) => Buffer.from([...line.matchAll(/<([0-9a-f]*)>/g)].map(([, hex]) => hex).join(''), 'hex').toString('latin1')).join('\n'));
};

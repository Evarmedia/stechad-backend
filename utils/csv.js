// A spreadsheet runs a cell that starts like a formula, so those get a leading quote mark. Phone numbers and
// plain numbers can't do anything and stay as they are.
const cell = (value) => {
  const text = Array.isArray(value) ? value.join('; ') : String(value || '');
  const formula = /^\s*[=+\-@]/.test(text) && !/^[+-]?[\d\s().-]+$/.test(text);
  return `"${formula ? "'" : ''}${text.replace(/"/g, '""')}"`;
};
const toCsv = (rows) => {
  const headers = Object.keys(rows[0]);
  return [headers.join(','), ...rows.map((row) => headers.map((header) => cell(row[header])).join(','))].join('\n');
};
module.exports = { toCsv };

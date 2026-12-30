// Nigeria's public holidays for a year. The Muslim ones follow the moon and are confirmed by the government only days
// before, so they are calculated from the tabular Islamic calendar and marked expected. A holiday on a weekend stays
// on its own date: the Public Holidays Act gives no day in lieu, and when a Monday is declared it is added by hand.
const DAY = 864e5, iso = (time) => new Date(time).toISOString().slice(0, 10);
const FIXED = [
  ["new-year", "New Year's Day", "01-01"], ["workers-day", "Workers' Day", "05-01"], ["democracy-day", "Democracy Day", "06-12"],
  ["independence-day", "Independence Day", "10-01"], ["christmas-day", "Christmas Day", "12-25"], ["boxing-day", "Boxing Day", "12-26"],
];
// Islamic month and day.
const LUNAR = {
  "10-1": ["eid-el-fitr", "Eid-el-Fitr"], "10-2": ["eid-el-fitr-2", "Eid-el-Fitr (second day)"],
  "12-10": ["eid-el-kabir", "Eid-el-Kabir"], "12-11": ["eid-el-kabir-2", "Eid-el-Kabir (second day)"],
  "3-12": ["eid-ul-maulud", "Eid-ul-Maulud"],
};
const islamic = new Intl.DateTimeFormat("en-u-ca-islamic-civil-nu-latn", { day: "numeric", month: "numeric", year: "numeric", timeZone: "UTC" });

function easterSunday(year) { // Gregorian computus (Meeus)
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = b % 4, e = Math.floor((13 + 8 * b) / 25), g = (19 * a + b - Math.floor(b / 4) - e + 15) % 30;
  const h = (32 + 2 * d + 2 * Math.floor(c / 4) - g - (c % 4)) % 7, m = Math.floor((a + 11 * g + 22 * h) / 451), n = g + h - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

// `key` names the same holiday whenever the list is made again; the Islamic year in it keeps two Eids in one calendar year apart.
function nigerianHolidays(year) {
  const easter = easterSunday(year), found = FIXED.map(([key, name, day]) => ({ holiday_key: `${key}-${year}`, name, date: `${year}-${day}`, expected: false }));
  found.push({ holiday_key: `good-friday-${year}`, name: "Good Friday", date: iso(easter - 2 * DAY), expected: false }, { holiday_key: `easter-monday-${year}`, name: "Easter Monday", date: iso(easter + DAY), expected: false });
  for (let time = Date.UTC(year, 0, 1); time < Date.UTC(year + 1, 0, 1); time += DAY) {
    const parts = Object.fromEntries(islamic.formatToParts(time).map(({ type, value }) => [type, value])), [key, name] = LUNAR[`${parts.month}-${parts.day}`] || [];
    if (key) found.push({ holiday_key: `${key}-${parts.year}`, name, date: iso(time), expected: true });
  }
  return found.sort((a, b) => a.date.localeCompare(b.date));
}
module.exports = { nigerianHolidays };

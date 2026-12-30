const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nigerianHolidays } = require('../utils/nigerianHolidays');
const on = (year, key) => nigerianHolidays(year).filter((day) => day.holiday_key.startsWith(key)).map((day) => day.date);

test('fixed days, Easter, and the Muslim holidays as estimates', () => {
  // 2026: Eid-el-Kabir was declared for 27 and 28 May; Eid-el-Fitr was celebrated on 20 March.
  assert.deepEqual(nigerianHolidays(2026).map((day) => [day.date, day.name, day.expected]), [
    ['2026-01-01', "New Year's Day", false], ['2026-03-20', 'Eid-el-Fitr', true], ['2026-03-21', 'Eid-el-Fitr (second day)', true], ['2026-04-03', 'Good Friday', false], ['2026-04-06', 'Easter Monday', false],
    ['2026-05-01', "Workers' Day", false], ['2026-05-27', 'Eid-el-Kabir', true], ['2026-05-28', 'Eid-el-Kabir (second day)', true], ['2026-06-12', 'Democracy Day', false], ['2026-08-26', 'Eid-ul-Maulud', true],
    ['2026-10-01', 'Independence Day', false], ['2026-12-25', 'Christmas Day', false], ['2026-12-26', 'Boxing Day', false],
  ]);
  assert.deepEqual([2024, 2025, 2027, 2038].map((year) => on(year, 'easter-monday')[0]), ['2024-04-01', '2025-04-21', '2027-03-29', '2038-04-26']);
});
test('two Eids in one calendar year are two holidays, and every key is used once', () => {
  assert.deepEqual(on(2033, 'eid-el-fitr-1'), ['2033-01-03', '2033-12-23']);
  const keys = Array.from({ length: 30 }, (_, index) => nigerianHolidays(2026 + index)).flat().map((day) => day.holiday_key);
  assert.equal(new Set(keys).size, keys.length);
});
test('only platform super admins manage the calendar', () => {
  const { ROLES } = require('../services/platformCatalog');
  for (const role of ROLES) assert.deepEqual([role.permission_keys.includes('platform.holidays.read'), role.permission_keys.includes('platform.holidays.manage')], [role.role_key !== 'platform_sales', role.role_key === 'platform_super_admin'], role.role_key);
});

// Possible duplicate sign-ups (6c, #12): rules only, no AI. A pending sign-up is compared with every
// other talent the organization can see (waiting, approved or declined; never people who left). Two rules:
//   phone         the same phone number: digits only, last 10 compared (+234 803… = 0803…), 7 digits or more
//   name_birthday the same first and last name (case and spaces ignored) and the same birthday (day and month)
// Flags only: nothing is declined or merged. An admin can dismiss a pair, and it never shows again.
const { randomUUID } = require('node:crypto');
const { QueryTypes } = require('sequelize');

const table = (db, name) => db.getQueryInterface().queryGenerator.quoteTable(db.options.schema ? { tableName: name, schema: db.options.schema } : name);
const fullName = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email || null;

// talent_id -> [{ talent_id, name, email, status, reasons }] for the given talents of one organization.
async function find(db, organizationId, talentIds, transaction) {
  if (!talentIds.length) return new Map();
  const t = (name) => table(db, name);
  const phone = (alias) => `RIGHT(REGEXP_REPLACE(COALESCE(${alias}.phone_number, ''), '[^0-9]', '', 'g'), 10)`;
  const part = (column) => `LOWER(REGEXP_REPLACE(COALESCE(${column}, ''), '\\s', '', 'g'))`;
  // First and last name both present, kept apart so "Ann Abel" is not "Anna Bel".
  const name = (alias) => `CASE WHEN ${part(alias + '.first_name')} <> '' AND ${part(alias + '.last_name')} <> '' THEN ${part(alias + '.first_name')} || '|' || ${part(alias + '.last_name')} END`;
  const rows = await db.query(`SELECT * FROM (
      SELECT tal.talent_id, other.talent_id AS other_id, other.pool_status AS status, ou.first_name, ou.last_name, ou.email,
        (LENGTH(${phone('u')}) >= 7 AND ${phone('u')} = ${phone('ou')}) AS same_phone,
        (${name('u')} = ${name('ou')} AND tal.date_of_birth IS NOT NULL AND tal.date_of_birth = other.date_of_birth) AS same_name_birthday
      FROM ${t('talents')} tal
      JOIN ${t('users')} u ON u.user_id = tal.user_id
      JOIN ${t('talents')} other ON other.organization_id = tal.organization_id AND other.talent_id <> tal.talent_id AND other.user_id <> tal.user_id
        AND other.pool_status IN ('pending', 'approved', 'declined')
      JOIN ${t('users')} ou ON ou.user_id = other.user_id
      WHERE tal.organization_id = :org AND tal.talent_id IN (:ids)
        AND NOT EXISTS (SELECT 1 FROM ${t('talent_duplicate_dismissals')} d WHERE d.organization_id = tal.organization_id
          AND d.talent_id = LEAST(tal.talent_id, other.talent_id) AND d.other_talent_id = GREATEST(tal.talent_id, other.talent_id))
    ) pairs WHERE same_phone OR same_name_birthday ORDER BY talent_id, other_id`,
  { replacements: { org: organizationId, ids: talentIds }, type: QueryTypes.SELECT, transaction });
  const found = new Map();
  for (const row of rows) {
    const reasons = [...(row.same_phone ? ['phone'] : []), ...(row.same_name_birthday ? ['name_birthday'] : [])];
    found.set(row.talent_id, [...(found.get(row.talent_id) || []), { talent_id: row.other_id, name: fullName(row), email: row.email, status: row.status, reasons }]);
  }
  return found;
}

// Records that two talents of the organization are not the same person. Repeating it is harmless.
async function dismiss(db, organizationId, talentId, otherTalentId, userId, transaction) {
  const [first, second] = [talentId, otherTalentId].sort();
  await db.query(`INSERT INTO ${table(db, 'talent_duplicate_dismissals')} (dismissal_id, organization_id, talent_id, other_talent_id, dismissed_by_user_id)
    VALUES (:id, :org, :first, :second, :user) ON CONFLICT (organization_id, talent_id, other_talent_id) DO NOTHING`,
  { replacements: { id: randomUUID(), org: organizationId, first, second, user: userId }, transaction });
}

module.exports = { find, dismiss };

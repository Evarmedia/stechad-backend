// Payroll settings: the platform's master switch (platform.payroll.read to view, platform.payroll.manage
// to change; off until someone turns it on) and each organization's split of gross pay, pensions and payday.
const db = require('../../config/database');
const { fail } = require('../billing/domain');
const { recordAudit } = require('../../utils/audit');
const models = () => require('../../models');

async function platformView() {
  const { PayrollSettings, User } = models();
  const row = await PayrollSettings.findByPk('platform');
  const user = row?.updated_by_user_id ? await User.unscoped().findByPk(row.updated_by_user_id, { attributes: ['first_name', 'last_name', 'email'] }) : null;
  const fairsure = require('./fairsure');
  return {
    enabled: Boolean(row?.enabled), updated_at: row?.updated_at || null,
    updated_by: user && ([user.first_name, user.last_name].filter(Boolean).join(' ') || user.email),
    provider: { configured: fairsure.configured(), environment: fairsure.environment() },
  };
}
async function platformUpdate(req) {
  const authorization = require('../platformAuthorization');
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') throw fail(400, 'PAYROLL_SETTINGS_INVALID', 'enabled must be true or false');
  await db.transaction(async (transaction) => {
    await authorization.serialize(transaction);
    await authorization.requireAccess(req, 'platform.payroll.manage', transaction);
    await require('../platformMfa').requireAssurance(req, transaction);
    const reason = authorization.reason(req.body.reason);
    await models().PayrollSettings.upsert({ settings_key: 'platform', enabled, updated_by_user_id: req.identity.user_id }, { transaction });
    await authorization.audit(req.identity, 'platform.payroll.settings_updated', 'PayrollSettings', null, { enabled, reason }, transaction);
  });
  return platformView();
}

const SPLIT = ['basic', 'housing', 'transport', 'other'];
const view = (row) => ({ split: Object.fromEntries(SPLIT.map((key) => [key, row[`${key}_bp`]])), pension_enabled: row.pension_enabled, payday: row.payday, revision: row.revision });
async function organizationSettings(organizationId, transaction) {
  const { PayrollOrganizationSettings } = models();
  return view(await PayrollOrganizationSettings.findByPk(organizationId, { transaction }) || PayrollOrganizationSettings.build({ organization_id: organizationId }));
}
function validate(input) {
  const invalid = (message) => fail(400, 'PAYROLL_SETTINGS_INVALID', message);
  const split = input?.split;
  if (!split || SPLIT.some((key) => !Number.isInteger(split[key]) || split[key] < 0) || SPLIT.reduce((sum, key) => sum + split[key], 0) !== 10000) throw invalid('Basic, housing, transport and other must add up to 100%');
  if (typeof input.pension_enabled !== 'boolean') throw invalid('pension_enabled must be true or false');
  if (!Number.isInteger(input.payday) || input.payday < 1 || input.payday > 31) throw invalid('Payday must be a day from 1 to 31');
  return { ...Object.fromEntries(SPLIT.map((key) => [`${key}_bp`, split[key]])), pension_enabled: input.pension_enabled, payday: input.payday };
}
async function saveOrganizationSettings(actor, organizationId, input) {
  const values = validate(input);
  return db.transaction(async (transaction) => {
    const row = await editable(models().PayrollOrganizationSettings, { organization_id: organizationId }, input.revision, transaction);
    const changed = Object.keys(values).filter((key) => values[key] !== row[key]);
    await row.update({ ...values, revision: row.revision + 1 }, { transaction });
    await recordAudit({ action: 'payroll.settings_updated', target_type: 'PayrollSettings', target_id: organizationId, organizationId, actor, changes: { changed_fields: changed } }, transaction);
    return view(row);
  });
}

// The row to change, created on first use and locked, if it is still the revision the editor saw.
async function editable(Model, key, revision, transaction) {
  await Model.findOrCreate({ where: key, defaults: key, transaction });
  const row = await Model.findOne({ where: key, transaction, lock: transaction.LOCK.UPDATE });
  if (row.revision !== (revision ?? 0)) throw fail(409, 'PAYROLL_CHANGED', 'Someone else changed this. Reload to see their changes.');
  return row;
}

module.exports = { platformView, platformUpdate, organizationSettings, saveOrganizationSettings, editable };

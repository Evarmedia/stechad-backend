// AI settings endpoints: the platform AI page (platform.ai.read to view, platform.ai.manage to
// change) and an organization's own AI switch (members view, owners and admins change).
const { fn, col, literal, Op } = require('sequelize');
const db = require('../../config/database');
const settingsStore = require('./settings');
const ai = require('./index');
const { registry, modelsFor } = require('./providers');
const models = () => require('../../models');

async function monthUsage() {
  const rows = await models().AiUsage.findAll({
    where: { created_at: { [Op.gte]: ai.monthStart() } },
    attributes: ['provider_key', 'task_key', [fn('COUNT', col('usage_id')), 'requests'], [fn('SUM', col('cost_usd')), 'cost_usd'], [fn('SUM', literal('CASE WHEN error_code IS NULL THEN 0 ELSE 1 END')), 'failed'], [fn('SUM', literal('CASE WHEN fell_back THEN 1 ELSE 0 END')), 'fell_back']],
    group: ['provider_key', 'task_key'], raw: true,
  });
  const total = (key) => rows.reduce((sum, row) => sum + Number(row[key] || 0), 0);
  const by = (field) => Object.values(rows.reduce((groups, row) => {
    const name = row[field] || 'none';
    groups[name] ||= { [field]: row[field], requests: 0, cost_usd: 0 };
    groups[name].requests += Number(row.requests); groups[name].cost_usd += Number(row.cost_usd || 0);
    return groups;
  }, {}));
  return { requests: total('requests'), failed: total('failed'), fell_back: total('fell_back'), by_provider: by('provider_key'), by_task: by('task_key') };
}
async function platformView() {
  const settings = await settingsStore.load();
  const providers = await Promise.all(Object.values(registry()).map(async (provider) => ({ key: provider.key, name: provider.name, capabilities: provider.capabilities, configured: provider.configured(), models: await modelsFor(provider) })));
  return { settings, providers, spend: { month_start: ai.monthStart(), spent_usd: await ai.monthSpend(), cap_usd: settings.spend_cap_usd }, usage: await monthUsage() };
}
async function platformUpdate(req) {
  const authorization = require('../platformAuthorization');
  const config = settingsStore.validate(req.body?.settings);
  await db.transaction(async (transaction) => {
    await authorization.serialize(transaction);
    await authorization.requireAccess(req, 'platform.ai.manage', transaction);
    await require('../platformMfa').requireAssurance(req, transaction);
    const reason = authorization.reason(req.body.reason);
    const { AiSettings } = models();
    const row = await AiSettings.findByPk('platform', { transaction, lock: transaction.LOCK.UPDATE });
    const before = row ? settingsStore.withDefaults(row.config) : settingsStore.withDefaults(settingsStore.DEFAULTS);
    if (row) await row.update({ config, updated_by_user_id: req.identity.user_id }, { transaction });
    else await AiSettings.create({ settings_key: 'platform', config, updated_by_user_id: req.identity.user_id }, { transaction });
    const changed = Object.keys(config).filter((key) => JSON.stringify(config[key]) !== JSON.stringify(before[key]));
    await authorization.audit(req.identity, 'platform.ai.settings_updated', 'AiSettings', null, { changed, reason }, transaction);
  });
  return platformView();
}

async function organizationView(actor, organizationId) {
  const { requireMembership } = require('../organizationMembership');
  const membership = await requireMembership(actor.user_id, organizationId);
  const settings = await settingsStore.load();
  let included = true, allowance = null;
  try { allowance = await ai.allowance(organizationId, settings); }
  catch (error) { if (!['FEATURE_NOT_ENTITLED', 'SUBSCRIPTION_UNAVAILABLE', 'SUBSCRIPTION_REQUIRED'].includes(error.code)) throw error; included = false; }
  return {
    enabled: membership.organization.settings?.ai_enabled !== false,
    can_manage: ['owner', 'admin'].includes(membership.membership_role),
    // STECHAD's master switch hides AI everywhere; a reached spend cap only pauses requests until next month.
    platform_enabled: settings.enabled,
    spend_paused: await ai.monthSpend() >= settings.spend_cap_usd,
    included,
    allowance: allowance && { used: allowance.used, limit: allowance.limit, period_end: allowance.period_end },
  };
}
async function setOrganizationEnabled(actor, organizationId, enabled) {
  const { fail, audit } = require('../organizationMembership');
  if (typeof enabled !== 'boolean') throw fail('enabled must be true or false', 400);
  await require('../tenantContext').runWithoutTenant(() => db.transaction(async (transaction) => {
    const organization = await require('../organizationJoinRequests').lockManagedOrganization(actor, organizationId, transaction);
    await organization.update({ settings: { ...organization.settings, ai_enabled: enabled } }, { transaction });
    await audit(actor, organizationId, enabled ? 'organization.ai_enabled' : 'organization.ai_disabled', organizationId, {}, transaction);
  }));
  return organizationView(actor, organizationId);
}
module.exports = { platformView, platformUpdate, organizationView, setOrganizationEnabled };

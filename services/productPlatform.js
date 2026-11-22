const db = require('../config/database');
const { Product, ProductRoleTemplate } = require('../models');
const access = require('./productAccess');
const auth = require('./platformAuthorization');
const mfa = require('./platformMfa');
const { normalizeProductPermissions } = require('./hrProductPermissions');
async function mutation(req, work) {
  const reason = auth.reason(req.body.reason);
  return db.transaction(async (transaction) => { await auth.serialize(transaction); await auth.requireAccess(req, 'platform.products.manage', transaction); await mfa.requireAssurance(req, transaction); return work(transaction, reason); });
}
async function update(req) {
  access.productKey(req.params.productKey);
  const values = {};
  if (req.body.name !== undefined) values.name = access.text(req.body.name, 100);
  if (req.body.description !== undefined) values.description = access.text(req.body.description, 1000, true) || '';
  if (req.body.status !== undefined) { if (!['available', 'coming_soon', 'unavailable'].includes(req.body.status)) throw auth.fail(400, 'PRODUCT_STATUS_INVALID'); values.status = req.body.status; }
  if (req.body.self_service !== undefined) { if (typeof req.body.self_service !== 'boolean') throw auth.fail(400, 'PRODUCT_SELF_SERVICE_INVALID'); values.self_service = req.body.self_service; }
  if (req.params.productKey !== 'hr' && (values.status === 'available' || values.self_service === true)) throw auth.fail(400, 'PRODUCT_NOT_IMPLEMENTED');
  if (!Object.keys(values).length) throw auth.fail(400, 'PRODUCT_CHANGE_REQUIRED');
  return mutation(req, async (transaction, reason) => {
    const product = await Product.findByPk(req.params.productKey, { transaction, lock: transaction.LOCK.UPDATE });
    if (!product) throw auth.fail(404, 'PRODUCT_NOT_FOUND');
    await product.update(values, { transaction });
    await auth.audit(req.identity, 'platform.product.updated', 'Product', product.product_key, { ...values, reason }, transaction);
    return { product: (await access.listCatalog(transaction)).find((p) => p.product_key === product.product_key) };
  });
}
async function templates(req) { access.productKey(req.params.productKey, true); return { versions: (await ProductRoleTemplate.findAll({ where: { product_key: req.params.productKey }, order: [['version', 'ASC']] })).map(({ version, roles }) => ({ version, roles })) }; }
async function publish(req) {
  access.productKey(req.params.productKey, true);
  if (!Number.isInteger(req.body.version) || req.body.version < 2 || !Array.isArray(req.body.roles) || req.body.roles.length < 5 || req.body.roles.length > 50) throw auth.fail(400, 'PRODUCT_TEMPLATE_INVALID');
  const keys = ['super_admin', 'admin', 'project_manager', 'talent', 'staff'];
  const roles = req.body.roles.map((r) => {
    if (!r || typeof r.template_key !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(r.template_key) || typeof r.role_key !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(r.role_key) || (keys.includes(r.template_key) ? r.role_key !== r.template_key : (!r.role_key.startsWith('custom_') || keys.includes(r.role_key)))) throw auth.fail(400, 'PRODUCT_TEMPLATE_ROLE_INVALID');
    return { template_key: r.template_key, role_key: r.role_key, name: access.text(r.name, 100), description: r.description === undefined ? null : access.text(r.description, 1000, true), permission_keys: normalizeProductPermissions(r.permission_keys) };
  });
  if (new Set(roles.map((r) => r.template_key)).size !== roles.length || new Set(roles.map((r) => r.role_key)).size !== roles.length || keys.some((key) => !roles.some((r) => r.template_key === key))) throw auth.fail(400, 'PRODUCT_TEMPLATE_ROLE_INVALID');
  return mutation(req, async (transaction, reason) => {
    const product = await Product.findByPk('hr', { transaction, lock: transaction.LOCK.UPDATE });
    if (req.body.version !== product.template_version + 1) throw auth.fail(409, 'PRODUCT_TEMPLATE_VERSION_CONFLICT');
    await ProductRoleTemplate.create({ product_key: 'hr', version: req.body.version, roles }, { transaction });
    await product.update({ template_version: req.body.version }, { transaction });
    await auth.audit(req.identity, 'platform.product.template_published', 'Product', 'hr', { version: req.body.version, reason }, transaction);
    return { version: req.body.version };
  });
}
async function provision(req) {
  if (!['active', 'suspended'].includes(req.body.status)) throw auth.fail(400, 'PRODUCT_STATUS_INVALID');
  return access.activate({ actor: req.identity, organizationId: req.params.organizationId, productKey: req.params.productKey, source: 'platform', status: req.body.status, reason: req.body.reason, req });
}
module.exports = { update, templates, publish, provision };

// One step from a verified account to a working organization: create it, turn on HR,
// make the creator its HR administrator and, when they chose a plan with a free trial, start it.
const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { Organization, User } = require('../models');
const membership = require('./organizationMembership');
const products = require('./productAccess');

const fail = (message, status = 400, code) => Object.assign(new Error(message), { status, code });
const slugify = (name) => name.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90).replace(/-+$/, '');

// "acme-ltd", or the first free "acme-ltd-2", "acme-ltd-3", … A clash with a concurrent sign-up is retried by setup().
async function freeSlug(name, transaction) {
  const base = slugify(name) || 'organization';
  const taken = new Set((await Organization.findAll({ where: { slug: { [Op.or]: [base, { [Op.like]: `${base}-%` }] } }, attributes: ['slug'], transaction })).map((row) => row.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

async function create(actor, name, slug) {
  return sequelize.transaction(async (transaction) => {
    const created = await membership.createOrganization(actor, { name, slug: slug || await freeSlug(name, transaction) }, { transaction });
    const organizationId = created.organization.organization_id;
    const { roles } = await products.activate({ actor, organizationId, productKey: 'hr', transaction });
    const admin = roles.find((role) => role.role_key === 'super_admin');
    if (!admin) throw fail('HR could not be set up for this organization', 500, 'ORGANIZATION_SETUP_FAILED');
    await products.setAssignment({ actor, organizationId, membershipId: created.membership.membership_id, roleId: admin.role_id, transaction });
    await User.unscoped().update({ pending_organization_name: null }, { where: { user_id: actor.user_id }, transaction });
    return created;
  });
}

async function setup(actor, input = {}) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 2 || name.length > 200) throw fail('Enter your company name (2 to 200 characters)', 400, 'ORGANIZATION_NAME_INVALID');
  // A chosen web address must be free; a generated one is retried if someone takes it first.
  const chosen = typeof input.slug === 'string' && input.slug.trim() ? input.slug.trim().toLowerCase() : null;
  let created;
  for (let attempt = 1; !created; attempt += 1) {
    try { created = await create(actor, name, chosen); }
    catch (error) { if (chosen || error.code !== 'ORGANIZATION_SLUG_TAKEN' || attempt >= 3) throw error; }
  }
  const { organization } = created;
  let trialStarted = false;
  if (input.plan_id) {
    // The organization exists whatever happens here: a plan without a trial, or a used trial, goes to checkout instead.
    try { await require('./billing/subscriptions').trial(actor, organization.organization_id, { plan_id: input.plan_id, seats: input.seats }); trialStarted = true; }
    catch { trialStarted = false; }
  }
  return { organization: { organization_id: organization.organization_id, name: organization.name, slug: organization.slug }, membership_id: created.membership.membership_id, trial_started: trialStarted };
}

module.exports = { setup, slugify, freeSlug };

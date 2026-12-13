// Email invites to an organization's talent pool, sent by the people who manage its talent page.
// Each invite carries a personal code that lasts 14 days. Someone who joins with the invited email
// is approved straight away, even when the page asks for approval (see talentPool.join).
const { randomBytes, createHash } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../config/database');
const m = require('../models');
const talentPage = require('./talentPage');
const { normalizeEmail, emailWhere } = require('../utils/email');
const { runWithoutTenant, isUUID } = require('./tenantContext');

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const PER_SEND = 20;
const PER_DAY = 100;
const LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const SENT = 'talent_pool.invite_sent';
const hash = (code) => createHash('sha256').update(code).digest('hex');
const frontend = () => (process.env.NODE_ENV === 'production' ? process.env.FRONTEND_PROD_URL : process.env.FRONTEND_URL) || 'http://localhost:5173';
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fullName = (user) => [user?.first_name, user?.last_name].filter(Boolean).join(' ') || null;
const validEmail = (email) => typeof email === 'string' && email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

async function audit(actor, organizationId, action, inviteId, changes, transaction) {
  const recorded = await require('../utils/audit').organizationActor(organizationId, actor, changes, transaction);
  await m.AuditLog.create({ organization_id: organizationId, actor_user_id: recorded.actor_user_id, actor_name: actor.email, action, target_type: 'TalentPoolInvite', target_id: inviteId, changes: recorded.changes }, { transaction });
}
// Emails sent in the last 24 hours, resends included.
const sentToday = (organizationId, transaction) => m.AuditLog.count({ where: { organization_id: organizationId, action: SENT, occurred_at: { [Op.gte]: new Date(Date.now() - 24 * 60 * 60 * 1000) } }, transaction });

// Managing invites needs the talent page published: the invite links to it.
async function managed(actor, organizationId, transaction) {
  await talentPage.requireManager(actor, organizationId, transaction);
  // One send at a time per organization, so two sends cannot pass the daily limit together.
  const organization = await m.Organization.findByPk(organizationId, { transaction, lock: transaction.LOCK.UPDATE });
  const page = await m.TalentPage.findByPk(organizationId, { transaction });
  return { organization, published: Boolean(page?.published) };
}
function requirePublished(published) {
  if (!published) throw fail(409, 'TALENT_PAGE_NOT_PUBLISHED', 'Publish your talent page before inviting people to it');
}

function deliver(transaction, { organization, inviter, email, code }) {
  const url = `${frontend()}/talent/${encodeURIComponent(organization.slug)}?invite=${encodeURIComponent(code)}`;
  const from = fullName(inviter) ? `${fullName(inviter)} from ${organization.name}` : organization.name;
  const message = `${from} invited you to join ${organization.name}'s talent pool, so they can contact you about roles that fit you. Sign up with this email address (${email}) within 14 days and you'll join straight away.`;
  transaction.afterCommit(() => require('../utils/sendEmail')({ to: email, subject: `${organization.name} invited you to join their talent pool`, htmlFilePath: require('node:path').join(__dirname, '../templates/workforceNotification.html'), replacements: { title: escape(`Join ${organization.name}'s talent pool`), message: escape(message), url } })
    .catch((error) => console.error('Talent pool invite email failed:', error.name)));
}
// A fresh personal code for a new invite or a resend; the old code stops working.
async function issue(row, values, transaction) {
  const code = randomBytes(24).toString('base64url');
  const now = new Date();
  row.set({ ...values, code_hash: hash(code), status: 'pending', expires_at: new Date(now.getTime() + LIFETIME_MS), last_sent_at: now });
  await row.save({ transaction });
  return code;
}

function view(invite, people) {
  const expired = invite.status === 'pending' && invite.expires_at <= new Date();
  return {
    invite_id: invite.invite_id, email: invite.email, status: expired ? 'expired' : invite.status,
    sent_at: invite.last_sent_at, send_count: invite.send_count, expires_at: invite.expires_at,
    responded_at: invite.responded_at, invited_by: fullName(people.get(invite.invited_by_user_id)) || people.get(invite.invited_by_user_id)?.email || null,
  };
}
async function views(rows, transaction) {
  const ids = [...new Set(rows.map((row) => row.invited_by_user_id))];
  const people = new Map(ids.length ? (await m.User.unscoped().findAll({ where: { user_id: ids }, attributes: ['user_id', 'first_name', 'last_name', 'email'], transaction })).map((user) => [user.user_id, user]) : []);
  return rows.map((row) => view(row, people));
}
const limits = (sent) => ({ per_send: PER_SEND, per_day: PER_DAY, sent_today: sent, left_today: Math.max(0, PER_DAY - sent) });

function list(actor, organizationId, query = {}) {
  const offset = Number.parseInt(query.offset ?? 0, 10);
  if (!Number.isInteger(offset) || offset < 0) throw fail(400, 'TALENT_INVITES_OFFSET_INVALID', 'Offset must be a whole number');
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await talentPage.requireManager(actor, organizationId, transaction);
    const rows = await m.TalentPoolInvite.findAll({ where: { organization_id: organizationId }, order: [['created_at', 'DESC']], limit: PAGE_SIZE + 1, offset, transaction });
    return { invites: await views(rows.slice(0, PAGE_SIZE), transaction), next_offset: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null, limits: limits(await sentToday(organizationId, transaction)) };
  }));
}

// What happens to one address, before anything is sent.
async function outcomeFor(organizationId, email, transaction) {
  const user = await m.User.unscoped().findOne({ where: emailWhere(email), attributes: ['user_id'], paranoid: false, transaction });
  if (user) {
    const talent = await m.Talent.findOne({ where: { organization_id: organizationId, user_id: user.user_id }, attributes: ['pool_status'], transaction });
    if (talent?.pool_status === 'declined') return { outcome: 'declined' };
    const member = await m.OrganizationMembership.findOne({ where: { organization_id: organizationId, user_id: user.user_id, status: 'active' }, attributes: ['membership_id'], transaction });
    if (member) return { outcome: talent && talent.pool_status !== 'left' ? 'already_in_pool' : 'already_member' };
  }
  const invite = await m.TalentPoolInvite.findOne({ where: { organization_id: organizationId, email, status: 'pending' }, transaction, lock: transaction.LOCK.UPDATE });
  if (invite && invite.expires_at > new Date()) return { outcome: 'already_invited' };
  return { outcome: 'sent', expired: invite };
}

// Up to 20 addresses at a time and 100 emails a day. Addresses that can't be invited are skipped with a reason;
// if the rest would pass the daily limit, nothing is sent.
function send(actor, organizationId, input = {}) {
  const raw = input?.emails;
  if (!Array.isArray(raw) || !raw.length) throw fail(400, 'TALENT_INVITES_EMAILS_REQUIRED', 'Add at least one email address');
  const seen = new Set();
  const entries = raw.map((value) => {
    const email = typeof value === 'string' ? normalizeEmail(value) : null;
    if (!validEmail(email)) return { email: typeof value === 'string' ? value.trim().slice(0, 320) : '', outcome: 'invalid' };
    if (seen.has(email)) return { email, outcome: 'duplicate' };
    seen.add(email);
    return { email };
  });
  if (seen.size > PER_SEND) throw fail(400, 'TALENT_INVITES_TOO_MANY', `You can invite up to ${PER_SEND} people at a time`);
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    const { organization, published } = await managed(actor, organizationId, transaction);
    requirePublished(published);
    for (const entry of entries.filter((item) => !item.outcome)) Object.assign(entry, await outcomeFor(organizationId, entry.email, transaction));
    const sending = entries.filter((entry) => entry.outcome === 'sent');
    const already = await sentToday(organizationId, transaction);
    if (already + sending.length > PER_DAY) throw fail(429, 'TALENT_INVITES_DAILY_LIMIT', `You can send ${PER_DAY} invites a day. You have ${Math.max(0, PER_DAY - already)} left today.`);
    const inviter = await m.User.unscoped().findByPk(actor.user_id, { attributes: ['first_name', 'last_name'], transaction });
    for (const entry of sending) {
      // An expired invite to the same address is renewed rather than duplicated.
      const row = entry.expired || m.TalentPoolInvite.build({ organization_id: organizationId, email: entry.email, invited_by_user_id: actor.user_id, send_count: 1 });
      const code = await issue(row, entry.expired ? { send_count: row.send_count + 1, invited_by_user_id: actor.user_id } : {}, transaction);
      await audit(actor, organizationId, SENT, row.invite_id, { resend: Boolean(entry.expired) }, transaction);
      deliver(transaction, { organization, inviter, email: entry.email, code });
    }
    return { results: entries.map(({ email, outcome }) => ({ email, outcome })), limits: limits(already + sending.length) };
  }));
}

async function inviteFor(organizationId, inviteId, transaction) {
  if (!isUUID(inviteId)) throw fail(404, 'TALENT_INVITE_NOT_FOUND', 'Invite not found');
  const invite = await m.TalentPoolInvite.findOne({ where: { organization_id: organizationId, invite_id: inviteId }, transaction, lock: transaction.LOCK.UPDATE });
  if (!invite) throw fail(404, 'TALENT_INVITE_NOT_FOUND', 'Invite not found');
  if (invite.status !== 'pending') throw fail(409, 'TALENT_INVITE_CLOSED', invite.status === 'accepted' ? 'This person has already joined' : 'This invite was cancelled');
  return invite;
}
// A resend gives a new code and 14 more days, and counts toward the daily limit.
function resend(actor, organizationId, inviteId) {
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    const { organization, published } = await managed(actor, organizationId, transaction);
    requirePublished(published);
    const invite = await inviteFor(organizationId, inviteId, transaction);
    const already = await sentToday(organizationId, transaction);
    if (already + 1 > PER_DAY) throw fail(429, 'TALENT_INVITES_DAILY_LIMIT', `You can send ${PER_DAY} invites a day. Try again tomorrow.`);
    const inviter = await m.User.unscoped().findByPk(actor.user_id, { attributes: ['first_name', 'last_name'], transaction });
    const code = await issue(invite, { send_count: invite.send_count + 1 }, transaction);
    await audit(actor, organizationId, SENT, invite.invite_id, { resend: true }, transaction);
    deliver(transaction, { organization, inviter, email: invite.email, code });
    const [result] = await views([invite], transaction);
    return { invite: result, limits: limits(already + 1) };
  }));
}
function revoke(actor, organizationId, inviteId) {
  return runWithoutTenant(() => db.transaction(async (transaction) => {
    await managed(actor, organizationId, transaction);
    const invite = await inviteFor(organizationId, inviteId, transaction);
    await invite.update({ status: 'revoked', code_hash: null, responded_at: new Date() }, { transaction });
    await audit(actor, organizationId, 'talent_pool.invite_revoked', invite.invite_id, {}, transaction);
    const [result] = await views([invite], transaction);
    return { invite: result };
  }));
}

// Public: whether a code from an invite link still works, with a hint of the address it was sent to.
const maskEmail = (email) => { const [name, domain] = email.split('@'); return `${name.slice(0, 1)}${'•'.repeat(Math.max(1, Math.min(name.length - 1, 6)))}@${domain}`; };
async function publicInvite(slug, code) {
  const { organization } = await talentPage.publicPage(slug);
  if (typeof code !== 'string' || code.length < 16 || code.length > 128) throw fail(404, 'TALENT_INVITE_NOT_FOUND', 'This invite link has expired or was cancelled');
  const invite = await runWithoutTenant(() => m.TalentPoolInvite.findOne({ where: { organization_id: organization.organization_id, code_hash: hash(code), status: 'pending', expires_at: { [Op.gt]: new Date() } } }));
  if (!invite) throw fail(404, 'TALENT_INVITE_NOT_FOUND', 'This invite link has expired or was cancelled');
  return { email_hint: maskEmail(invite.email), expires_at: invite.expires_at };
}

// Used by talentPool.join inside its transaction: the person's own verified email has a live invite.
async function claim(organizationId, user, transaction) {
  const email = normalizeEmail(user.email);
  if (!validEmail(email)) return null;
  const invite = await m.TalentPoolInvite.findOne({ where: { organization_id: organizationId, email, status: 'pending', expires_at: { [Op.gt]: new Date() } }, transaction, lock: transaction.LOCK.UPDATE });
  if (!invite) return null;
  await invite.update({ status: 'accepted', code_hash: null, accepted_user_id: user.user_id, responded_at: new Date() }, { transaction });
  return invite;
}

module.exports = { list, send, resend, revoke, publicInvite, claim, PER_SEND, PER_DAY };

// Emailed six-digit codes that confirm actions that can't be undone: deleting an organization or an
// account (on top of a typed phrase) and approving a payroll. Google-only accounts have no password, so
// the code proves control of the email address. Only an HMAC of the code is stored; a code works once, for
// 10 minutes, and five wrong tries use it up. One new code a minute.
const { createHmac, randomInt, timingSafeEqual } = require('node:crypto');
const path = require('node:path');
const { Op } = require('sequelize');
const escapeHtml = require('../utils/escapeHtml');

const LIFETIME_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const fail = (message, status, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const models = () => require('../models');
const secret = () => process.env.CONFIRMATION_CODE_SECRET || process.env.JWT_SECRET;
const digest = (codeId, code) => createHmac('sha256', secret()).update(`${codeId}:${code}`).digest('hex');

// A new code for this person and purpose (and organization); earlier unused ones stop working. `subject`
// ties it to one version of one thing: it only works for exactly that.
async function issue({ purpose, user, organizationId = null, subject = null, transaction }) {
  const { ConfirmationCode } = models();
  const scope = { purpose, user_id: user.user_id, organization_id: organizationId };
  const recent = await ConfirmationCode.findOne({ where: { ...scope, created_at: { [Op.gt]: new Date(Date.now() - RESEND_MS) } }, transaction });
  if (recent) throw fail('A code was just sent. Wait a minute before asking for another.', 429, 'CONFIRMATION_CODE_RECENT', { retry_at: new Date(+recent.created_at + RESEND_MS) });
  await ConfirmationCode.update({ consumed_at: new Date() }, { where: { ...scope, consumed_at: null }, transaction });
  const code = String(randomInt(0, 1000000)).padStart(6, '0');
  const row = ConfirmationCode.build({ ...scope, subject, expires_at: new Date(Date.now() + LIFETIME_MS), code_hash: 'pending' });
  row.code_hash = digest(row.code_id, code);
  await row.save({ transaction });
  return { code, expires_at: row.expires_at };
}

// Use up the code if it matches; otherwise count the try. Runs in its own transaction (call it before
// the action's), so a wrong try is recorded even though the action then fails. Throws 400 for a wrong,
// expired or used code.
async function consume({ purpose, userId, organizationId = null, subject = null, code }) {
  const { ConfirmationCode } = models();
  const invalid = () => fail('That code is wrong or has expired. Ask for a new one.', 400, 'CONFIRMATION_CODE_INVALID');
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) throw invalid();
  const accepted = await require('../config/database').transaction(async (transaction) => {
    const row = await ConfirmationCode.findOne({ where: { purpose, user_id: userId, organization_id: organizationId, consumed_at: null }, order: [['created_at', 'DESC']], transaction, lock: transaction.LOCK.UPDATE });
    if (!row || +row.expires_at <= Date.now() || row.attempts >= MAX_ATTEMPTS || row.subject !== subject) return false;
    const expected = Buffer.from(row.code_hash, 'hex'), given = Buffer.from(digest(row.code_id, code.trim()), 'hex');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) { await row.increment('attempts', { transaction }); return false; }
    await row.update({ consumed_at: new Date() }, { transaction });
    return true;
  });
  if (!accepted) throw invalid();
}

async function send({ user, code, heading, message, subject }) {
  await require('../utils/sendEmail')({
    to: user.email, subject,
    htmlFilePath: path.join(__dirname, '..', 'templates', 'confirmationCode.html'),
    replacements: { heading: escapeHtml(heading), firstName: escapeHtml(user.first_name || 'there'), message: escapeHtml(message), code },
  });
}

module.exports = { issue, consume, send, MAX_ATTEMPTS };

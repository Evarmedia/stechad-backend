// Thirty days after a person deletes their account, what is theirs alone is erased: profile details,
// CVs and talent profiles' personal fields, tax ID, pension PIN and bank accounts, their name on applications, chats they wrote, notifications, personal exports and
// sign-in records. The user row stays as "Deleted user" because employer records (attendance, leave,
// expenses, applications) point at it; its email becomes a placeholder, so the address can sign up again.
const { Op, QueryTypes } = require('sequelize');
const { runWithoutTenant } = require('./tenantContext');

// Personal fields cleared on a talent profile; the employer's own notes and decisions stay.
const TALENT_PERSONAL = ['cv_object_name', 'date_of_birth', 'referee_info', 'special_preferences', 'certifications', 'consented_at', 'interested_job_id',
  'language_proficiency', 'has_drivers_license', 'has_car', 'is_native', 'work_authorized', 'years_of_experience', 'newsletter', 'follows_linkedin',
  'open_to_nearby_cities', 'open_to_training', 'is_freelancer'];
const TALENT_LISTS = ['languages', 'project_types', 'specialization'];

// Object names inside chat attachments, whatever shape a client stored them in.
function attachmentObjects(attachments) {
  const found = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) {
      if (['object_name', 'objectName'].includes(key) && typeof entry === 'string') found.push(entry); else walk(entry);
    }
  };
  walk(attachments);
  return found;
}

async function purge(userId, { sequelize = require('../config/database'), storage = require('../config/gcpStorage').bucket } = {}) {
  const schema = sequelize.options.schema || sequelize.schema || 'public';
  const table = (name) => sequelize.getQueryInterface().queryGenerator.quoteTable({ tableName: name, schema });
  const run = (sql, transaction, type) => sequelize.query(sql, { bind: [userId], transaction, ...(type ? { type } : {}) });
  const { User, IdentityAuditLog } = require('../models');
  const result = await sequelize.transaction(async (transaction) => {
    const user = await User.unscoped().findByPk(userId, { transaction, lock: transaction.LOCK.UPDATE });
    // Restored, already purged, or not due: leave it.
    if (!require('./accountDeletion').ownerDeleted(user) || +user.purge_after > Date.now()) return null;
    const files = [];
    if (user.avatar_object_name) files.push(user.avatar_object_name);
    const talents = await run(`SELECT cv_object_name FROM ${table('talents')} WHERE user_id = $1 AND cv_object_name IS NOT NULL`, transaction, QueryTypes.SELECT);
    files.push(...talents.map((row) => row.cv_object_name));
    const exports = await run(`SELECT object_name FROM ${table('data_exports')} WHERE requested_by_user_id = $1 AND kind = 'personal' AND object_name IS NOT NULL`, transaction, QueryTypes.SELECT);
    files.push(...exports.map((row) => row.object_name));
    const messages = await run(`SELECT attachments FROM ${table('messages')} WHERE sender_id = $1 AND attachments IS NOT NULL`, transaction, QueryTypes.SELECT);
    for (const row of messages) files.push(...attachmentObjects(row.attachments));

    await run(`UPDATE ${table('talents')} SET ${TALENT_PERSONAL.map((column) => `${column} = NULL`).join(', ')}, ${TALENT_LISTS.map((column) => `${column} = ARRAY[]::text[]`).join(', ')}, updated_at = now() WHERE user_id = $1`, transaction);
    // Applications keep the employer's record of the candidacy, under the placeholder name.
    await run(`UPDATE ${table('applications')} SET talent_name = 'Deleted user' WHERE talent_id IN (SELECT talent_id FROM ${table('talents')} WHERE user_id = $1)`, transaction);
    // Their messages stay as "deleted" placeholders, so other people's replies keep their place.
    await run(`UPDATE ${table('messages')} SET content = '', attachments = '[]'::jsonb, is_deleted = true, deleted_at = COALESCE(deleted_at, now()), updated_at = now() WHERE sender_id = $1`, transaction);
    for (const name of ['notifications', 'attendance_locations', 'ai_ask_threads', 'ai_ask_pins', 'chat_user_states', 'ChatParticipants', 'auth_sessions', 'auth_legacy_exchanges', 'auth_oauth_attempts', 'confirmation_codes']) await run(`DELETE FROM ${table(name)} WHERE user_id = $1`, transaction);
    await run(`DELETE FROM ${table('data_exports')} WHERE requested_by_user_id = $1 AND kind = 'personal'`, transaction);
    // Payslips and payments are the employer's records and stay; what the next payslip would be made from goes.
    await run(`UPDATE ${table('payroll_people')} SET tax_id = NULL, pension_pin = NULL, updated_at = now() WHERE user_id = $1`, transaction);
    await run(`DELETE FROM ${table('payroll_bank_accounts')} WHERE user_id = $1`, transaction);
    await run(`UPDATE ${table('talent_duplicate_dismissals')} SET dismissed_by_user_id = NULL WHERE dismissed_by_user_id = $1`, transaction);
    await run(`UPDATE ${table('users')} SET email = 'deleted-' || user_id || '@deleted.invalid', first_name = 'Deleted', last_name = 'user', password = NULL, phone_number = NULL, avatar_object_name = NULL,
      city = NULL, country = NULL, linkedin_url = NULL, website_url = NULL, pending_organization_name = NULL, reset_password_token = NULL, reset_password_expires = NULL,
      is_active = false, session_version = session_version + 1, purged_at = now(), updated_at = now() WHERE user_id = $1`, transaction);
    await IdentityAuditLog.create({ actor_user_id: null, actor_name: 'STECHAD', action: 'account.purged', target_type: 'GlobalUser', target_id: userId, changes: { files: files.length } }, { transaction });
    return { files: [...new Set(files.filter(Boolean))] };
  });
  if (!result) return null;
  // Storage last: a failure leaves an orphaned object, never a row pointing at a missing file.
  for (const name of result.files) await storage.file(name).delete({ ignoreNotFound: true }).catch((error) => console.error('Account purge file removal failed:', error.message));
  return result;
}

async function runDue({ limit = 25 } = {}) {
  const { User } = require('../models');
  const due = await User.unscoped().findAll({ where: { purge_after: { [Op.lte]: new Date() }, purged_at: null }, attributes: ['user_id'], limit, order: [['purge_after', 'ASC']] });
  let purged = 0;
  for (const row of due) {
    try { if (await purge(row.user_id)) purged += 1; }
    catch (error) { console.error('Account purge failed:', row.user_id, error.message); }
  }
  return purged;
}
function startScheduler() {
  const tick = () => runWithoutTenant(() => runDue()).catch((error) => console.error('Account purge scheduler failed:', error.message));
  const timer = setInterval(tick, 60 * 60 * 1000); timer.unref(); void tick(); return timer;
}

module.exports = { purge, runDue, startScheduler, attachmentObjects };

// An organization's public talent page: typed sections edited as a draft, published for everyone to see.
// It is the HR plan feature hr.talent_page; organizations whose plan lacks it have no page at all.
const { randomUUID } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../config/database');
const m = require('../models');
const membership = require('./organizationMembership');
const { THEMES, fail, isUUID, defaultContent, validateContent, fileIds, withImageUrls } = require('./talentPageContent');

const FEATURE = 'hr.talent_page';
const PERMISSION = 'hr.talent_page.manage';
const MEDIA_PURPOSE = 'talent-page';
const KEEP_VERSIONS = 10;

// The plan must include the talent page and HR must be on; a suspended or inactive organization has none.
async function requireFeature(organizationId, transaction) {
  const activation = await m.OrganizationProduct.findOne({ where: { organization_id: organizationId, product_key: 'hr', status: 'active' }, transaction });
  if (!activation) throw fail(403, 'PRODUCT_ACTIVATION_REQUIRED', 'HR is not turned on for this organization');
  await require('./billing/subscriptions').requireAccess(organizationId, 'hr', { transaction, feature: FEATURE });
}
// Organization owners and admins always manage the page; HR roles can be given the permission.
async function requireManager(actor, organizationId, transaction) {
  const member = await membership.requireMembership(actor.user_id, organizationId, { transaction });
  await requireFeature(organizationId, transaction);
  if (['owner', 'admin'].includes(member.membership_role)) return member;
  const assignment = await m.ProductAssignment.findOne({ where: { organization_id: organizationId, product_key: 'hr', membership_id: member.membership_id, status: 'active' }, transaction });
  const role = assignment && await m.Role.findOne({ where: { organization_id: organizationId, role_id: assignment.role_id }, transaction });
  if (!role?.permissions_managed || !role.permission_keys?.includes(PERMISSION)) throw fail(403, 'TALENT_PAGE_FORBIDDEN', 'You need permission to manage the talent page');
  return member;
}
async function pageFor(organizationId, transaction, lock = false) {
  const organization = await m.Organization.findByPk(organizationId, { transaction });
  await m.TalentPage.findOrCreate({ where: { organization_id: organizationId }, defaults: { organization_id: organizationId, draft: defaultContent(organization.name) }, transaction });
  return { organization, page: await m.TalentPage.findByPk(organizationId, { transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) }) };
}
async function assertMedia(organizationId, content, transaction) {
  const ids = [...new Set(fileIds(content))];
  if (!ids.length) return;
  const found = await m.StoredFile.count({ where: { organization_id: organizationId, purpose: MEDIA_PURPOSE, file_id: ids }, transaction });
  if (found !== ids.length) throw fail(400, 'TALENT_PAGE_MEDIA_UNKNOWN', 'An image on the page is not in your media library');
}
// JSONB reorders object keys, so compare by value, not by serialized text.
const same = (a, b) => require('node:util').isDeepStrictEqual(a, b);
function adminView({ organization, page }, versions) {
  return {
    organization: { organization_id: organization.organization_id, name: organization.name, slug: organization.slug },
    draft: page.draft, revision: page.revision,
    published: Boolean(page.published), published_at: page.published_at, has_unpublished_changes: !page.published || !same(page.draft, page.published),
    settings: { approval_required: page.approval_required, hide_from_search: page.hide_from_search },
    versions,
  };
}
async function versionList(organizationId, transaction) {
  const rows = await m.TalentPageVersion.findAll({ where: { organization_id: organizationId }, order: [['published_at', 'DESC']], limit: KEEP_VERSIONS, attributes: ['version_id', 'published_at', 'published_by_user_id'], transaction });
  const people = new Map((await m.User.unscoped().findAll({ where: { user_id: [...new Set(rows.map((row) => row.published_by_user_id))] }, attributes: ['user_id', 'first_name', 'last_name', 'email'], transaction })).map((user) => [user.user_id, [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email]));
  return rows.map((row) => ({ version_id: row.version_id, published_at: row.published_at, published_by: people.get(row.published_by_user_id) || null }));
}
const audit = (actor, organizationId, action, changes, transaction) => membership.audit(actor, organizationId, action, organizationId, changes, transaction);
// Every change reads and writes under the organization's page lock and checks the revision the editor saw.
function change(actor, organizationId, work, { expectRevision } = {}) {
  return db.transaction(async (transaction) => {
    await requireManager(actor, organizationId, transaction);
    const state = await pageFor(organizationId, transaction, true);
    if (expectRevision !== undefined && expectRevision !== state.page.revision) throw fail(409, 'TALENT_PAGE_CONFLICT', 'Someone else changed this page. Reload to see their changes.');
    await work(state, transaction);
    return adminView(state, await versionList(organizationId, transaction));
  });
}

async function get(actor, organizationId) {
  return db.transaction(async (transaction) => {
    await requireManager(actor, organizationId, transaction);
    return adminView(await pageFor(organizationId, transaction), await versionList(organizationId, transaction));
  });
}
function saveDraft(actor, organizationId, input = {}) {
  const content = validateContent(input.content);
  return change(actor, organizationId, async ({ page }, transaction) => {
    await assertMedia(organizationId, content, transaction);
    await page.update({ draft: content, revision: page.revision + 1 }, { transaction });
  }, { expectRevision: input.revision });
}
function publish(actor, organizationId, input = {}) {
  return change(actor, organizationId, async ({ page }, transaction) => {
    const content = validateContent(page.draft);
    await assertMedia(organizationId, content, transaction);
    await page.update({ published: content, published_at: new Date(), published_by_user_id: actor.user_id, revision: page.revision + 1 }, { transaction });
    await m.TalentPageVersion.create({ organization_id: organizationId, content, published_by_user_id: actor.user_id }, { transaction });
    const stale = await m.TalentPageVersion.findAll({ where: { organization_id: organizationId }, order: [['published_at', 'DESC']], offset: KEEP_VERSIONS, attributes: ['version_id'], transaction });
    if (stale.length) await m.TalentPageVersion.destroy({ where: { version_id: stale.map((row) => row.version_id) }, transaction });
    await audit(actor, organizationId, 'talent_page.published', {}, transaction);
  }, { expectRevision: input.revision });
}
function unpublish(actor, organizationId) {
  return change(actor, organizationId, async ({ page }, transaction) => {
    if (!page.published) return;
    await page.update({ published: null, published_at: null, published_by_user_id: null, revision: page.revision + 1 }, { transaction });
    await audit(actor, organizationId, 'talent_page.unpublished', {}, transaction);
  });
}
function restore(actor, organizationId, versionId) {
  if (!isUUID(versionId)) throw fail(404, 'TALENT_PAGE_VERSION_NOT_FOUND', 'Version not found');
  return change(actor, organizationId, async ({ page }, transaction) => {
    const version = await m.TalentPageVersion.findOne({ where: { organization_id: organizationId, version_id: versionId }, transaction });
    if (!version) throw fail(404, 'TALENT_PAGE_VERSION_NOT_FOUND', 'Version not found');
    await page.update({ draft: version.content, revision: page.revision + 1 }, { transaction });
  });
}
function settings(actor, organizationId, input = {}) {
  const allowed = ['approval_required', 'hide_from_search', 'slug'];
  if (!input || typeof input !== 'object' || !Object.keys(input).length || Object.keys(input).some((key) => !allowed.includes(key))) throw fail(400, 'TALENT_PAGE_SETTINGS_INVALID', 'Unknown talent page setting');
  for (const key of ['approval_required', 'hide_from_search']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw fail(400, 'TALENT_PAGE_SETTINGS_INVALID', `${key} must be true or false`);
  if (input.slug !== undefined && (typeof input.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.slug) || input.slug.length > 100)) throw fail(400, 'ORGANIZATION_SLUG_INVALID', 'Use lowercase letters, numbers and single hyphens in the page address');
  return change(actor, organizationId, async (state, transaction) => {
    const values = Object.fromEntries(['approval_required', 'hide_from_search'].filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
    if (Object.keys(values).length) await state.page.update(values, { transaction });
    if (input.slug !== undefined && input.slug !== state.organization.slug) {
      // Changing the address breaks links already shared; the editor warns before sending this.
      await state.organization.update({ slug: input.slug }, { transaction }).catch((error) => {
        if (error.name === 'SequelizeUniqueConstraintError') throw fail(409, 'ORGANIZATION_SLUG_TAKEN', 'That page address is already taken. Choose a different one.');
        throw error;
      });
    }
    await audit(actor, organizationId, 'talent_page.settings_updated', { changed_fields: Object.keys(input) }, transaction);
  });
}

// Images: PNG, JPEG or WebP up to 5 MB, recognised by their first bytes rather than their name.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
function imageType(buffer) {
  if (buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buffer.length > 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}
const bucket = () => require('../config/gcpStorage').bucket;
const signed = async (objectName, seconds) => (await bucket().file(objectName).getSignedUrl({ version: 'v4', action: 'read', expires: Date.now() + seconds * 1000 }))[0];
const mediaView = async (row) => ({ file_id: row.file_id, created_at: row.created_at, url: await signed(row.object_name, 3600) });
async function uploadMedia(actor, organizationId, file) {
  if (!file?.buffer?.length) throw fail(400, 'TALENT_PAGE_MEDIA_REQUIRED', 'Choose an image to upload');
  if (file.buffer.length > MAX_IMAGE_BYTES) throw fail(413, 'TALENT_PAGE_MEDIA_TOO_LARGE', 'Images can be up to 5 MB');
  const type = imageType(file.buffer);
  if (!type) throw fail(415, 'TALENT_PAGE_MEDIA_TYPE', 'Use a PNG, JPG or WebP image');
  await db.transaction((transaction) => requireManager(actor, organizationId, transaction));
  const objectName = `organizations/${organizationId}/${MEDIA_PURPOSE}/${randomUUID()}.${type.ext}`;
  await bucket().file(objectName).save(file.buffer, { resumable: false, contentType: type.mime, metadata: { contentType: type.mime } });
  const row = await m.StoredFile.create({ organization_id: organizationId, owner_user_id: actor.user_id, object_name: objectName, purpose: MEDIA_PURPOSE });
  return { file: await mediaView(row) };
}
async function listMedia(actor, organizationId) {
  const used = await db.transaction(async (transaction) => {
    await requireManager(actor, organizationId, transaction);
    const page = await m.TalentPage.findByPk(organizationId, { transaction });
    return [...fileIds(page?.draft), ...fileIds(page?.published)];
  });
  const find = (where, limit) => m.StoredFile.findAll({ where: { organization_id: organizationId, purpose: MEDIA_PURPOSE, ...where }, order: [['created_at', 'DESC']], limit });
  const newest = await find({}, 200);
  // Older images the page uses are listed too, or the editor would show them as missing.
  const older = used.filter((id) => !newest.some((row) => row.file_id === id));
  return { files: await Promise.all([...newest, ...(older.length ? await find({ file_id: older }) : [])].map(mediaView)) };
}
async function deleteMedia(actor, organizationId, fileId) {
  if (!isUUID(fileId)) throw fail(404, 'TALENT_PAGE_MEDIA_NOT_FOUND', 'Image not found');
  const objectName = await db.transaction(async (transaction) => {
    await requireManager(actor, organizationId, transaction);
    const { page } = await pageFor(organizationId, transaction, true);
    if ([...fileIds(page.draft), ...fileIds(page.published)].includes(fileId)) throw fail(409, 'TALENT_PAGE_MEDIA_IN_USE', 'This image is on the page. Remove it from the page first.');
    const row = await m.StoredFile.findOne({ where: { organization_id: organizationId, purpose: MEDIA_PURPOSE, file_id: fileId }, transaction });
    if (!row) throw fail(404, 'TALENT_PAGE_MEDIA_NOT_FOUND', 'Image not found');
    await row.destroy({ transaction });
    return row.object_name;
  });
  await bucket().file(objectName).delete({ ignoreNotFound: true }).catch(() => undefined);
  return { deleted: true };
}

// Public: only a published page of an active organization whose plan includes the feature, else "not found".
async function publicPage(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 100) throw fail(404, 'TALENT_PAGE_NOT_FOUND', 'This page isn\'t available');
  const organization = await m.Organization.findOne({ where: { slug, status: 'active' } });
  const page = organization && await m.TalentPage.findByPk(organization.organization_id);
  if (!page?.published) throw fail(404, 'TALENT_PAGE_NOT_FOUND', 'This page isn\'t available');
  try { await requireFeature(organization.organization_id); } catch { throw fail(404, 'TALENT_PAGE_NOT_FOUND', 'This page isn\'t available'); }
  return { organization, page };
}
async function publicView(slug) {
  const { organization, page } = await publicPage(slug);
  // A blank section's name is private to the editor.
  const sections = page.published.sections.filter((section) => section.enabled).map(({ name, ...section }) => section);
  const content = withImageUrls({ ...page.published, sections }, (id) => `/api/public/talent-pages/${organization.slug}/media/${id}`);
  const showsRoles = content.sections.some((section) => section.type === 'roles');
  const roles = showsRoles ? (await openPublicJobs(organization.organization_id, ['jobs_id', 'title', 'location', 'job_type', 'remote'], 20))
    .map((job) => ({ job_id: job.jobs_id, title: job.title, location: job.location, job_type: job.job_type, remote: Boolean(job.remote) })) : [];
  return { organization: { name: organization.name, slug: organization.slug }, content, roles, hide_from_search: page.hide_from_search, published_at: page.published_at };
}
// Public jobs: open, marked for the talent page and not past their deadline (a deadline lasts its whole day).
const publicJobWhere = (organizationId) => ({ organization_id: organizationId, status: 'active', show_on_talent_page: true, [Op.or]: [{ deadline: null }, { deadline: { [Op.gte]: new Date(Date.now() - 86400000) } }] });
const openPublicJobs = (organizationId, attributes, limit) => m.Job.findAll({ where: publicJobWhere(organizationId), attributes, order: [['created_at', 'DESC']], limit });
// This is an unauthenticated publication boundary: list the fields, never send a whole Job.
const PUBLIC_JOB_FIELDS = ['jobs_id', 'title', 'company', 'location', 'description', 'job_type', 'employment_type', 'salary', 'duration', 'openings', 'experience_level', 'skills_required', 'responsibilities', 'requirements', 'remote', 'deadline', 'posted_at'];
async function publicJob(slug, jobId) {
  const { organization } = await publicPage(slug);
  const job = isUUID(jobId) && await m.Job.findOne({ where: { ...publicJobWhere(organization.organization_id), jobs_id: jobId }, attributes: PUBLIC_JOB_FIELDS });
  if (!job) throw fail(404, 'TALENT_PAGE_JOB_NOT_FOUND', 'This role is no longer open');
  const { jobs_id, ...fields } = job.get({ plain: true });
  return { organization: { name: organization.name, slug: organization.slug }, job: { job_id: jobs_id, ...fields, remote: Boolean(fields.remote) } };
}
async function publicMediaUrl(slug, fileId) {
  const { organization, page } = await publicPage(slug);
  if (!isUUID(fileId) || !fileIds(page.published).includes(fileId)) throw fail(404, 'TALENT_PAGE_MEDIA_NOT_FOUND', 'Image not found');
  const row = await m.StoredFile.findOne({ where: { organization_id: organization.organization_id, purpose: MEDIA_PURPOSE, file_id: fileId } });
  if (!row) throw fail(404, 'TALENT_PAGE_MEDIA_NOT_FOUND', 'Image not found');
  return signed(row.object_name, 600);
}

module.exports = { FEATURE, PERMISSION, requireManager, THEMES, defaultContent, validateContent, imageType, get, saveDraft, publish, unpublish, restore, settings, uploadMedia, listMedia, deleteMedia, publicPage, publicView, publicJob, publicJobWhere, publicMediaUrl };

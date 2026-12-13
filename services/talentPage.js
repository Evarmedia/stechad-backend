// An organization's public talent page: typed sections edited as a draft, published for everyone to see.
// It is the HR plan feature hr.talent_page; organizations whose plan lacks it have no page at all.
const { randomUUID } = require('node:crypto');
const { Op } = require('sequelize');
const db = require('../config/database');
const m = require('../models');
const membership = require('./organizationMembership');

const FEATURE = 'hr.talent_page';
const PERMISSION = 'hr.talent_page.manage';
const MEDIA_PURPOSE = 'talent-page';
const THEMES = Object.freeze(['clean', 'editorial', 'bold', 'warm', 'dark']);
const DEFAULT_ACCENT = Object.freeze({ clean: '#2563eb', editorial: '#b4532a', bold: '#059669', warm: '#b45309', dark: '#2dd4bf' });
const KEEP_VERSIONS = 10;
// Which fields each section type has; hero and signup appear exactly once and signup is always shown.
const SECTION_FIELDS = Object.freeze({
  hero: ['title', 'body', 'image_file_id'], about: ['title', 'body'], why: ['title', 'items'], roles: ['title'],
  how: ['title', 'items'], faq: ['title', 'items'], text_image: ['title', 'body', 'image_file_id', 'image_side'], signup: ['title', 'body'],
});
const LIMITS = Object.freeze({ sections: 30, title: 200, body: 5000, items: 12, itemTitle: 120, itemText: 600 });
const fail = (status, code, message = code) => Object.assign(new Error(message), { status, code });
const isUUID = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function defaultContent(name) {
  return {
    theme: 'clean', accent: DEFAULT_ACCENT.clean, logo_file_id: null,
    sections: [
      { id: 'hero', type: 'hero', enabled: true, title: `Work with ${name}`, body: `Join ${name}'s talent pool to hear first when work that fits your skills opens up.`, image_file_id: null },
      { id: 'about', type: 'about', enabled: true, title: 'About us', body: `${name} works with skilled people on projects of every size. Join our talent pool and we'll contact you when work fits your skills.` },
      { id: 'why', type: 'why', enabled: true, title: 'Why work with us', items: [{ title: 'Clear briefs', text: 'Every piece of work starts with a written brief and a named contact.' }, { title: 'Fair terms', text: 'Pay and timelines are agreed before any work starts.' }, { title: 'Flexible work', text: 'Remote, hybrid or on-site, agreed for each piece of work.' }] },
      { id: 'roles', type: 'roles', enabled: true, title: 'Open roles' },
      { id: 'how', type: 'how', enabled: true, title: 'How it works', items: [{ title: 'Sign up', text: 'Tell us your main skill and where you are. A CV helps but is optional.' }, { title: 'We review', text: `${name} looks at every profile.` }, { title: 'Get matched', text: 'When work fits your skills, we contact you.' }] },
      { id: 'faq', type: 'faq', enabled: true, title: 'Questions', items: [{ title: 'Is there a fee to join?', text: 'No. Joining the talent pool is free.' }, { title: 'Who sees my profile?', text: `Only ${name}. Other companies on STECHAD can't see it.` }, { title: 'Can I leave later?', text: 'Yes, from your profile at any time.' }] },
      { id: 'signup', type: 'signup', enabled: true, title: 'Join our talent pool', body: 'It takes two minutes.' },
    ],
  };
}

// Rich text is a small markdown subset rendered without HTML; links may only be web or email links.
function richText(value, label) {
  if (typeof value !== 'string' || value.length > LIMITS.body) throw fail(400, 'TALENT_PAGE_INVALID', `${label} must be text of at most ${LIMITS.body} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw fail(400, 'TALENT_PAGE_INVALID', `${label} contains characters that can't be shown`);
  for (const [, url] of value.matchAll(/\[[^\]]*\]\(([^)\s]*)\)/g)) if (!/^(https?:\/\/[^\s]+|mailto:[^\s@]+@[^\s@]+)$/i.test(url)) throw fail(400, 'TALENT_PAGE_LINK_INVALID', 'Links must start with https://, http:// or mailto:');
  return value;
}
function line(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) throw fail(400, 'TALENT_PAGE_INVALID', `${label} is required (at most ${max} characters, one line)`);
  return value.trim();
}
function validateContent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'TALENT_PAGE_INVALID', 'Page content is required');
  if (!THEMES.includes(input.theme)) throw fail(400, 'TALENT_PAGE_INVALID', 'Choose one of the available themes');
  if (typeof input.accent !== 'string' || !/^#[0-9a-f]{6}$/i.test(input.accent)) throw fail(400, 'TALENT_PAGE_INVALID', 'The accent colour must look like #2563eb');
  if (input.logo_file_id != null && !isUUID(input.logo_file_id)) throw fail(400, 'TALENT_PAGE_INVALID', 'Unknown logo image');
  if (!Array.isArray(input.sections) || input.sections.length < 2 || input.sections.length > LIMITS.sections) throw fail(400, 'TALENT_PAGE_INVALID', `A page has between 2 and ${LIMITS.sections} sections`);
  const ids = new Set();
  const sections = input.sections.map((section, index) => {
    const label = `Section ${index + 1}`;
    if (!section || typeof section !== 'object' || !Object.hasOwn(SECTION_FIELDS, section.type)) throw fail(400, 'TALENT_PAGE_INVALID', `${label} has an unknown type`);
    const allowed = ['id', 'type', 'enabled', ...SECTION_FIELDS[section.type]];
    if (Object.keys(section).some((key) => !allowed.includes(key))) throw fail(400, 'TALENT_PAGE_INVALID', `${label} has fields its type doesn't use`);
    if (typeof section.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(section.id) || ids.has(section.id)) throw fail(400, 'TALENT_PAGE_INVALID', `${label} needs its own short id`);
    ids.add(section.id);
    if (typeof section.enabled !== 'boolean') throw fail(400, 'TALENT_PAGE_INVALID', `${label} must say whether it is shown`);
    const out = { id: section.id, type: section.type, enabled: section.type === 'signup' ? true : section.enabled, title: line(section.title, `${label} heading`, LIMITS.title) };
    if (SECTION_FIELDS[section.type].includes('body')) out.body = section.body == null ? '' : richText(section.body, `${label} text`);
    if (SECTION_FIELDS[section.type].includes('image_file_id')) {
      if (section.image_file_id != null && !isUUID(section.image_file_id)) throw fail(400, 'TALENT_PAGE_INVALID', `${label} has an unknown image`);
      out.image_file_id = section.image_file_id ?? null;
    }
    if (section.type === 'text_image') {
      if (!['left', 'right'].includes(section.image_side ?? 'right')) throw fail(400, 'TALENT_PAGE_INVALID', `${label} image side must be left or right`);
      out.image_side = section.image_side ?? 'right';
    }
    if (SECTION_FIELDS[section.type].includes('items')) {
      if (!Array.isArray(section.items) || section.items.length < 1 || section.items.length > LIMITS.items) throw fail(400, 'TALENT_PAGE_INVALID', `${label} has between 1 and ${LIMITS.items} items`);
      out.items = section.items.map((item, n) => {
        if (!item || typeof item !== 'object' || Object.keys(item).some((key) => !['title', 'text'].includes(key))) throw fail(400, 'TALENT_PAGE_INVALID', `${label} item ${n + 1} is invalid`);
        if (typeof item.text === 'string' && item.text.length > LIMITS.itemText) throw fail(400, 'TALENT_PAGE_INVALID', `${label} item ${n + 1} text is longer than ${LIMITS.itemText} characters`);
        return { title: line(item.title, `${label} item ${n + 1} title`, LIMITS.itemTitle), text: item.text == null ? '' : richText(item.text, `${label} item ${n + 1} text`) };
      });
    }
    return out;
  });
  for (const type of ['hero', 'signup']) if (sections.filter((section) => section.type === type).length !== 1) throw fail(400, 'TALENT_PAGE_INVALID', `A page has exactly one ${type === 'hero' ? 'Hero' : 'Sign-up'} section`);
  return { theme: input.theme, accent: input.accent.toLowerCase(), logo_file_id: input.logo_file_id ?? null, sections };
}
const fileIds = (content) => [content?.logo_file_id, ...(content?.sections || []).map((section) => section.image_file_id)].filter(Boolean);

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
  await db.transaction((transaction) => requireManager(actor, organizationId, transaction));
  const rows = await m.StoredFile.findAll({ where: { organization_id: organizationId, purpose: MEDIA_PURPOSE }, order: [['created_at', 'DESC']], limit: 200 });
  return { files: await Promise.all(rows.map(mediaView)) };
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
  const media = (id) => id ? `/api/public/talent-pages/${organization.slug}/media/${id}` : null;
  const content = { ...page.published, logo_url: media(page.published.logo_file_id), sections: page.published.sections.filter((section) => section.enabled).map(({ image_file_id, ...section }) => (image_file_id !== undefined ? { ...section, image_url: media(image_file_id) } : section)) };
  delete content.logo_file_id;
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

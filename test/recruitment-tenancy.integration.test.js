// Historical fixture; product enforcement is exercised by the product suites.
process.env.PRODUCT_ACCESS_ENFORCED = 'false';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.TENANCY_TEST_DATABASE_URL;
if (!url) test('recruitment HTTP/PostgreSQL seam (set TENANCY_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `recruitment_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false, pool: { max: 8 } }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const config = require.resolve('../config/database'); require.cache[config] = { id: config, filename: config, loaded: true, exports: db };
  const mail = require.resolve('../utils/sendEmail'); require.cache[mail] = { id: mail, filename: mail, loaded: true, exports: async () => {} };
  const models = require('../models');
  let server, origin, orgA, orgB, activeA, draftA, activeB, shared, talentUser, pmUser, otherPmUser, bOnly, talentA, talentB, pmA, pmB, otherPm;
  const profiles = {};
  before(async () => {
    await db.createSchema(schema); await db.sync();
    orgA = await models.Organization.create({ slug: 'stechad', name: 'Stechad' });
    orgB = await models.Organization.create({ slug: 'company-b', name: 'Company B' });
    const roles = {};
    for (const [org, key] of [[orgA, 'a'], [orgB, 'b']]) {
      roles[key] = {};
      for (const role_key of ['admin', 'staff', 'talent', 'project_manager']) roles[key][role_key] = await models.Role.create({ role_key, name: role_key, organization_id: org.organization_id, is_system: true });
    }
    async function identity(label, role = 'staff') { return models.User.create({ email: `${label}@example.test`, first_name: label, role_id: roles.a[role].role_id }); }
    shared = await identity('shared', 'admin'); talentUser = await identity('talent', 'talent'); pmUser = await identity('pm', 'project_manager'); otherPmUser = await identity('other-pm', 'project_manager');
    for (const [org, key] of [[orgA, 'a'], [orgB, 'b']]) for (const [user, role] of [[shared, key === 'a' ? 'admin' : 'staff'], [talentUser, 'talent'], [pmUser, 'project_manager'], [otherPmUser, key === 'a' ? 'project_manager' : 'admin']]) {
      const membership = await models.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id });
      profiles[`${key}:${user.user_id}`] = await models.HRProfile.create({ organization_id: org.organization_id, membership_id: membership.membership_id, user_id: user.user_id, role_id: roles[key][role].role_id, workforce_permissions: user === shared && key === 'b' ? ['create_projects'] : [] });
    }
    bOnly = await identity('b-only');
    const bMembership = await models.OrganizationMembership.create({ organization_id: orgB.organization_id, user_id: bOnly.user_id });
    await models.HRProfile.create({ organization_id: orgB.organization_id, membership_id: bMembership.membership_id, user_id: bOnly.user_id, role_id: roles.b.staff.role_id });
    talentA = await models.Talent.create({ organization_id: orgA.organization_id, user_id: talentUser.user_id, is_onboarded: true });
    talentB = await models.Talent.create({ organization_id: orgB.organization_id, user_id: talentUser.user_id, is_onboarded: true });
    pmA = await models.ProjectManager.create({ organization_id: orgA.organization_id, user_id: pmUser.user_id });
    pmB = await models.ProjectManager.create({ organization_id: orgB.organization_id, user_id: pmUser.user_id });
    otherPm = await models.ProjectManager.create({ organization_id: orgA.organization_id, user_id: otherPmUser.user_id });
    const job = { title: 'Published role', company: 'A', location: 'Remote', description: 'Public description' };
    activeA = await models.Job.create({ ...job, organization_id: orgA.organization_id, posted_by: pmUser.user_id, show_on_talent_page: true });
    draftA = await models.Job.create({ ...job, title: 'Secret draft', status: 'draft', organization_id: orgA.organization_id });
    activeB = await models.Job.create({ ...job, title: 'B role', organization_id: orgB.organization_id, show_on_talent_page: true });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/jobs', require('../routes/jobsRoutes'));
    for (const [prefix, name] of [['projects', 'project'], ['talents', 'talent'], ['interviews', 'interview'], ['applications', 'application'], ['pm', 'pm'], ['staff', 'staff']]) app.use(`/${prefix}`, require(`../routes/${name}Routes`));
    server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await db.dropSchema(schema, { cascade: true }); await db.close(); });
  const request = async (path, options = {}) => { const res = await fetch(origin + path, options); return { status: res.status, ...await res.json() }; };
  const privateRequest = (path, org = orgA, user = shared, method = 'GET', body) => request(path, { method, headers: { 'content-type': 'application/json', 'x-organization-id': org.organization_id, authorization: `Bearer ${require('jsonwebtoken').sign({ user_id: user.user_id, session_version: user.session_version }, process.env.JWT_SECRET)}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  test('public jobs select one organization, hide drafts and whitelist published fields', async () => {
    const a = await request('/jobs?status=draft');
    assert.equal(a.status, 200);
    assert.deepEqual(a.data.jobs.map((j) => j.jobs_id), [activeA.jobs_id]);
    assert.equal(a.data.pagination.totalItems, 1);
    for (const field of ['organization_id', 'posted_by', 'poster', 'applications', 'applications_count']) assert.equal(field in a.data.jobs[0], false, field);
    assert.equal((await request(`/jobs/${draftA.jobs_id}`)).status, 404);
    assert.equal((await request(`/jobs/${activeB.jobs_id}`)).status, 404);
    assert.equal((await request(`/jobs/${activeA.jobs_id}`)).data.poster, undefined);
    const b = await request('/jobs?organization_slug=company-b');
    assert.deepEqual(b.data.jobs.map((j) => j.jobs_id), [activeB.jobs_id]);
    assert.equal((await request('/jobs?organization_slug=missing')).status, 404);
  });
  test('signed-in HR job lists and details show only the selected organization', async () => {
    const ids = (response) => response.data.jobs.map((j) => j.jobs_id).sort();
    const a = await privateRequest('/jobs/organization', orgA);
    assert.equal(a.status, 200, JSON.stringify(a));
    assert.deepEqual(ids(a), [activeA.jobs_id, draftA.jobs_id].sort());
    assert.deepEqual(ids(await privateRequest('/jobs/organization', orgB, otherPmUser)), [activeB.jobs_id]);
    const draft = await privateRequest(`/jobs/organization/${draftA.jobs_id}`, orgA); assert.equal(draft.data?.title, 'Secret draft', JSON.stringify(draft));
    assert.equal((await privateRequest(`/jobs/organization/${activeB.jobs_id}`, orgA)).status, 404);
    // Talents browse their organization's open jobs only, without other applicants.
    assert.deepEqual(ids(await privateRequest('/jobs/organization?status=draft', orgA, talentUser)), [activeA.jobs_id]);
    assert.equal((await privateRequest(`/jobs/organization/${draftA.jobs_id}`, orgA, talentUser)).status, 404);
    const seen = await privateRequest(`/jobs/organization/${activeA.jobs_id}`, orgA, talentUser);
    assert.equal(seen.status, 200); assert.equal(seen.data.applications, undefined);
    assert.equal((await privateRequest('/jobs/organization', orgB, bOnly)).status, 403);
    assert.equal((await request('/jobs/organization')).status, 401);
  });
  test('HR project CRUD, counts, assignments and talent access stay in the selected organization', async () => {
    assert.equal((await privateRequest('/projects', orgA, shared, 'POST', { title: 'Forged', organization_id: orgB.organization_id })).status, 400);
    const a = await privateRequest('/projects', orgA, shared, 'POST', { title: 'A project', project_managers_id: pmA.project_managers_id, talent_ids: [talentA.talent_id] });
    assert.equal(a.status, 201, JSON.stringify(a));
    assert.equal(a.data.organization_id, orgA.organization_id);
    const id = a.data.projects_id;
    assert.equal((await privateRequest(`/projects/${id}`, orgB)).status, 404);
    assert.equal((await privateRequest('/projects', orgA, shared, 'POST', { title: 'Foreign talent', talent_ids: [talentB.talent_id] })).status, 400);
    assert.equal((await privateRequest('/projects', orgA, shared, 'POST', { title: 'Foreign manager', project_managers_id: pmB.project_managers_id })).status, 400);
    assert.equal((await privateRequest('/projects', orgA, shared, 'POST', { title: 'Foreign team', team: [bOnly.user_id] })).status, 400);
    assert.equal((await privateRequest(`/projects/${id}`, orgA, shared, 'PUT', { tasks: [{ title: 'Foreign assignee', assignee: bOnly.user_id }] })).status, 400);
    assert.equal((await privateRequest(`/projects/${id}`, orgA, shared, 'PUT', { talent_ids: [talentB.talent_id] })).status, 400);
    const [aList, bList] = await Promise.all([privateRequest('/projects?page=1&limit=10', orgA), privateRequest('/projects?page=1&limit=10', orgB)]);
    assert.equal(aList.data.pagination.totalItems, 1, JSON.stringify(aList));
    assert.equal(bList.data.pagination.totalItems, 0, JSON.stringify(bList));
    assert.equal((await privateRequest('/projects/stats/overview', orgA)).data.overview.totalProjects, 1);
    assert.equal((await privateRequest(`/talents/projects/${id}`, orgA, talentUser)).status, 200);
    assert.equal((await privateRequest(`/talents/projects/${id}`, orgB, talentUser)).status, 404);
    assert.equal((await privateRequest(`/projects/${id}`, orgA, otherPmUser, 'PUT', { title: 'Forbidden' })).status, 403);
    assert.equal((await privateRequest(`/projects/${id}`, orgA, shared, 'PUT', { title: 'Renamed' })).data.title, 'Renamed');
    assert.equal((await privateRequest(`/projects/${id}`, orgA, shared, 'DELETE')).status, 200);
  });
  test('job creation, management, deletion and private counts retain the PM resource boundary', async () => {
    const created = await privateRequest('/pm/jobs', orgA, pmUser, 'POST', { title: 'New job', company: 'A', location: 'Remote', description: 'Description', employment_type: 'contract', openings: 1, experience_level: 'expert', skills_required: ['Engineering'], requirements: ['Experience'], responsibilities: ['Delivery'], posted_by: otherPmUser.user_id });
    assert.equal(created.status, 201, JSON.stringify(created));
    assert.equal(created.data.organization_id, orgA.organization_id); assert.equal(created.data.posted_by, pmUser.user_id);
    const id = created.data.jobs_id;
    const [a, b] = await Promise.all([privateRequest('/pm/jobs', orgA, pmUser), privateRequest('/pm/jobs', orgB, pmUser)]);
    assert.equal(a.data.pagination.totalItems, 2); assert.equal(b.data.pagination.totalItems, 0);
    assert.equal((await privateRequest('/jobs/stats/overview', orgA)).data.overview.totalJobs, 3);
    assert.equal((await privateRequest('/jobs/stats/overview', orgB, pmUser)).data.overview.totalJobs, 1);
    assert.equal((await privateRequest(`/jobs/update/${id}`, orgB, pmUser, 'PUT', { title: 'Foreign update' })).status, 404);
    assert.equal((await privateRequest(`/jobs/${id}`, orgA, otherPmUser, 'DELETE')).status, 403);
    assert.equal((await privateRequest(`/jobs/update/${id}`, orgA, pmUser, 'PUT', { title: 'Updated job' })).data.title, 'Updated job');
    assert.equal((await privateRequest(`/jobs/${id}`, orgA, pmUser, 'DELETE')).status, 200);
    assert.equal((await privateRequest('/jobs/stats/overview', orgA)).data.overview.totalJobs, 2);
  });
  test('talent onboarding and nested profile lists preserve independent tenant profiles', async () => {
    const changed = await privateRequest('/talents/onboarding', orgA, talentUser, 'PUT', { years_of_experience: '8', specialization: ['A-private'] });
    assert.equal(changed.status, 200, JSON.stringify(changed));
    const [a, b] = await Promise.all([privateRequest('/talents/all?page=1&limit=10', orgA), privateRequest('/talents/all?page=1&limit=10', orgB, pmUser)]);
    assert.equal(a.status, 200, JSON.stringify(a)); assert.equal(b.status, 200, JSON.stringify(b));
    assert.equal(a.data.pagination.totalItems, 1); assert.equal(b.data.pagination.totalItems, 1);
    assert.equal(a.data.talents[0].talent_id, talentA.talent_id); assert.equal(b.data.talents[0].talent_id, talentB.talent_id);
    assert.deepEqual(a.data.talents[0].specialization, ['A-private']); assert.deepEqual(b.data.talents[0].specialization, []);
    assert.equal(a.data.talents[0].user.user_id, talentUser.user_id); assert.equal(b.data.talents[0].user.user_id, talentUser.user_id);
  });
  test('applications and interview participants are private and foreign assignments fail', async () => {
    assert.equal((await privateRequest(`/talents/jobs/${activeA.jobs_id}/apply`, orgB, talentUser, 'POST', {})).status, 404);
    const applied = await privateRequest(`/talents/jobs/${activeA.jobs_id}/apply`, orgA, talentUser, 'POST', {});
    assert.equal(applied.status, 201, JSON.stringify(applied));
    const applicationId = applied.data.applications_id;
    assert.equal((await privateRequest(`/applications/${applicationId}`, orgA)).status, 200);
    assert.equal((await privateRequest(`/applications/${applicationId}`, orgB)).status, 404);
    assert.equal((await privateRequest(`/applications/${applicationId}`, orgB, pmUser)).status, 404);
    assert.equal((await privateRequest('/applications/stats/overview', orgA)).data.overview.totalApplications, 1);
    assert.equal((await privateRequest('/applications', orgB)).status, 403);
    assert.equal((await privateRequest(`/jobs/${activeA.jobs_id}/applicants`, orgA, otherPmUser)).status, 403);
    assert.equal((await privateRequest(`/jobs/update/${activeA.jobs_id}`, orgA, otherPmUser, 'PUT', { title: 'Forbidden' })).status, 403);
    assert.equal((await privateRequest('/interviews', orgA, shared, 'POST', { talent_id: talentB.talent_id, job_id: activeA.jobs_id, date_time: '2026-12-10T12:00:00Z' })).status, 404);
    assert.equal((await privateRequest('/interviews', orgA, shared, 'POST', { talent_id: talentA.talent_id, job_id: activeB.jobs_id, date_time: '2026-12-10T12:00:00Z' })).status, 404);
    const interview = await privateRequest('/interviews', orgA, pmUser, 'POST', { talent_id: talentA.talent_id, job_id: activeA.jobs_id, date_time: '2026-12-10T12:00:00Z' });
    assert.equal(interview.status, 201, JSON.stringify(interview));
    const id = interview.data.interviews_id;
    assert.equal((await privateRequest(`/interviews/${id}`, orgB, talentUser)).status, 404);
    assert.equal((await privateRequest(`/interviews/${id}`, orgA, otherPmUser)).status, 403);
    assert.equal((await privateRequest(`/interviews/${id}`, orgA, talentUser)).status, 200);
    assert.equal((await privateRequest(`/interviews/${id}`, orgA, otherPmUser, 'PATCH', { status: 'cancelled' })).status, 403);
    for (const change of [{ zoom_link: 'https://evil.example' }, { status: 'completed', notes: 'mine' }, { phone_number: '1' }, { duration: 5 }]) assert.equal((await privateRequest(`/interviews/${id}`, orgA, talentUser, 'PATCH', change)).status, 403, JSON.stringify(change));
    assert.equal((await privateRequest(`/interviews/${id}`, orgA, talentUser)).data.zoom_link ?? null, interview.data.zoom_link ?? null, 'the interviewer\'s link is untouched');
    assert.equal((await privateRequest(`/interviews/${id}`, orgA, pmUser, 'PATCH', { zoom_link: 'https://meet.example/room' })).data.zoom_link, 'https://meet.example/room');
    assert.equal((await privateRequest(`/interviews/${id}`, orgA, talentUser, 'PATCH', { status: 'cancelled' })).status, 200);
    const history = await privateRequest('/talents/applications', orgB, talentUser);
    assert.equal(history.data.applications.length, 0, JSON.stringify(history));
  });
  test('manager and talent dashboards count only their own work, and talents have no attendance', async () => {
    const org = await models.Organization.create({ slug: 'boards', name: 'Boards' }), own = { organization_id: org.organization_id }, ago = (days) => new Date(Date.now() - days * 864e5);
    const join = async (user, role_key) => {
      const role = await models.Role.create({ ...own, role_key, name: role_key, is_system: true }), membership = await models.OrganizationMembership.create({ ...own, user_id: user.user_id });
      await models.HRProfile.create({ ...own, membership_id: membership.membership_id, user_id: user.user_id, role_id: role.role_id });
    };
    await join(pmUser, 'project_manager'); await join(talentUser, 'talent'); await join(shared, 'admin');
    const manager = await models.ProjectManager.create({ ...own, user_id: pmUser.user_id }), talent = await models.Talent.create({ ...own, user_id: talentUser.user_id, is_onboarded: true, specialization: ['Welding'] });
    const posting = { ...own, company: 'Co', location: 'Lagos', description: 'x' };
    const mine = await models.Job.create({ ...posting, title: 'Mine', status: 'active', posted_by: pmUser.user_id }), theirs = await models.Job.create({ ...posting, title: 'Theirs', status: 'active', posted_by: shared.user_id });
    for (const [job, status, days] of [[mine, 'pending', 0], [mine, 'shortlisted', 0], [mine, 'rejected', 200], [theirs, 'accepted', 0]]) await models.Application.create({ ...own, job_id: job.jobs_id, job_title: job.title, talent_id: talent.talent_id, status, created_at: ago(days) });
    for (const [days, status] of [[-2, 'scheduled'], [-1, 'rescheduled'], [-3, 'cancelled'], [1, 'scheduled']]) await models.Interview.create({ ...own, candidate_id: talent.talent_id, candidate_name: 'Talent', candidate_email: 't@example.test', interviewer_id: manager.project_managers_id, interviewer_email: 'pm@example.test', job_id: mine.jobs_id, job_title: 'Mine', date_time: ago(days), status });
    for (const [title, status, days] of [['Late', 'in_progress', 3], ['Open', 'planning', null], ['Next', 'on_hold', -5], ['Done', 'completed', 9]]) { const project = await models.Project.create({ ...own, title, status, project_managers_id: manager.project_managers_id, deadline: days === null ? null : ago(days) }); if (title !== 'Next') await project.addTalent(talent, { through: own }); }
    for (const [index, [currency, amount, status]] of [['NGN', 1000, 'paid'], ['NGN', 500, 'paid'], ['USD', 20, 'paid'], ['USD', 5, 'approved'], ['USD', 7, 'disputed']].entries()) await models.Invoice.create({ ...own, invoice_number: `B-${index}`, submitted_by: talentUser.user_id, invoice_type: 'talent', period: 'x', currency, amount, status });

    const pm = await privateRequest('/pm/dashboard', org, pmUser); assert.equal(pm.status, 200, JSON.stringify(pm));
    const { recruitment, projects, attendanceSummary, leave } = pm.data;
    assert.deepEqual(recruitment.applications.stages, { pending: 1, in_progress: 1, accepted: 0, rejected: 1 }, "someone else's job is not counted");
    assert.deepEqual([recruitment.applications.over_time.length, recruitment.applications.over_time.reduce((sum, week) => sum + week.count, 0)], [8, 2], 'an old application is outside the eight weeks');
    assert.equal(recruitment.applications.latest.length, 3); assert.deepEqual(recruitment.jobs, { active: 1, list: [{ ...recruitment.jobs.list[0], title: 'Mine', status: 'active', applications: 3 }] });
    assert.equal(recruitment.interviews.count, 2); assert.ok(recruitment.interviews.next[0].at < recruitment.interviews.next[1].at, 'the soonest first; cancelled and past ones are left out');
    assert.deepEqual([projects.active, projects.overdue, projects.completed, projects.list.map((row) => row.title)], [3, 1, 1, ['Late', 'Next', 'Open']]);
    assert.equal(attendanceSummary.today, null); assert.deepEqual(leave, []);

    const home = await privateRequest('/talents/dashboard', org, talentUser); assert.equal(home.status, 200, JSON.stringify(home));
    assert.deepEqual(home.data.recruitment.applications.stages, { pending: 1, in_progress: 1, accepted: 1, rejected: 1 }); assert.equal(home.data.recruitment.applications.over_time.length, 6);
    assert.deepEqual(home.data.projects.list.map((row) => row.title), ['Late', 'Open']); assert.equal(home.data.projects.completed, 1);
    assert.deepEqual(home.data.invoices, { paid: [{ currency: 'NGN', amount: 1500 }, { currency: 'USD', amount: 20 }], waiting: 1, disputed: 1 });
    assert.deepEqual(home.data.profile, { skills: ['Welding'], availability: 'available', missing: ['CV', 'Years of experience', 'Photo', 'Phone number'] });

    const usage = require('../services/billing/subscriptions'), { requireAccess } = usage;
    usage.requireAccess = async (id, product, { feature } = {}) => { if (['hr.recruitment', 'hr.projects'].includes(feature)) throw Object.assign(new Error('Not in the plan'), { status: 403, code: 'FEATURE_NOT_ENTITLED' }); };
    try { for (const [path, user] of [['/pm/dashboard', pmUser], ['/talents/dashboard', talentUser]]) { const small = await privateRequest(path, org, user); assert.equal(small.status, 200, JSON.stringify(small)); assert.deepEqual([small.data.recruitment, small.data.projects], [null, null], path); } }
    finally { usage.requireAccess = requireAccess; }

    for (const [path, method] of [['/staff/attendance', 'GET'], ['/staff/attendance/clock-in', 'POST'], ['/staff/attendance/clock-out', 'POST']]) assert.equal((await privateRequest(path, org, talentUser, method, method === 'POST' ? { work_log: 'x' } : undefined)).status, 403, path);
    assert.equal((await privateRequest('/staff/attendance/clock-in', org, pmUser, 'POST', {})).status, 201); assert.equal((await privateRequest('/staff/expenses', org, talentUser)).status, 200, 'talents still claim expenses');
  });
}

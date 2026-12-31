// Historical fixture; product enforcement is exercised by the product suites.
process.env.PRODUCT_ACCESS_ENFORCED = 'false';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const url = process.env.WORKFORCE_TEST_DATABASE_URL;
if (!url) test('tenant workforce HTTP/PostgreSQL (set WORKFORCE_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { Sequelize } = require('sequelize');
  const schema = `tenant_workforce_${randomUUID().replaceAll('-', '')}`;
  const db = new Sequelize(url, { schema, logging: false }); db.schema = schema;
  db.afterDefine((model) => { model.options.schema = schema; });
  const path = require.resolve('../config/database'); require.cache[path] = { id: path, filename: path, loaded: true, exports: db };
  const sentInvitations = [];
  const emailPath = require.resolve('../utils/sendEmail'); require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: async (message) => sentInvitations.push(message) };
  const models = require('../models');
  process.env.JWT_SECRET = 'tenant-workforce-test'; process.env.TENANCY_ENFORCED = 'true';
  process.env.GOOGLE_CLIENT_ID = 'test-client'; process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
  let server, origin, shared, employee, bAdministrator, a, b, aRole, bRole, aDepartment, bDepartment;
  before(async () => {
    await db.createSchema(schema); await db.sync();
    a = await models.Organization.create({ slug: 'a', name: 'A' }); b = await models.Organization.create({ slug: 'b', name: 'B' });
    aRole = await models.Role.create({ organization_id: a.organization_id, role_key: 'admin', name: 'Admin', is_system: true });
    bRole = await models.Role.create({ organization_id: b.organization_id, role_key: 'staff', name: 'Staff', is_system: true });
    shared = await models.User.create({ email: 'shared@example.test', role_id: aRole.role_id, job_title: 'Global legacy title' });
    employee = await models.User.create({ email: 'employee@example.test', role_id: aRole.role_id });
    bAdministrator = await models.User.create({ email: 'b-admin@example.test', role_id: aRole.role_id });
    const bAdminRole = await models.Role.create({ organization_id: b.organization_id, role_key: 'admin', name: 'Admin', is_system: true });
    const bAdminMembership = await models.OrganizationMembership.create({ organization_id: b.organization_id, user_id: bAdministrator.user_id, membership_role: 'owner' });
    await models.HRProfile.create({ organization_id: b.organization_id, membership_id: bAdminMembership.membership_id, user_id: bAdministrator.user_id, role_id: bAdminRole.role_id });
    for (const [org, person, role, title] of [[a, shared, aRole, 'A boss'], [b, shared, bRole, 'B staff'], [a, employee, aRole, 'A employee'], [b, employee, bRole, 'B employee']]) {
      const membership = await models.OrganizationMembership.create({ organization_id: org.organization_id, user_id: person.user_id, membership_role: person === shared ? 'owner' : 'member' });
      await models.HRProfile.create({ organization_id: org.organization_id, membership_id: membership.membership_id, user_id: person.user_id, role_id: role.role_id, job_title: title, employee_id: person === employee ? 'EMP-1' : 'BOSS-1' });
    }
    aDepartment = await models.Department.create({ organization_id: a.organization_id, name: 'A department', code: 'DEP' });
    bDepartment = await models.Department.create({ organization_id: b.organization_id, name: 'B department', code: 'DEP' });
    const express = require('express'); const app = express(); app.use(express.json());
    app.use('/admin', require('../routes/adminRoutes'));
    app.use('/management', require('../routes/managementRoutes'));
    app.use('/staff', require('../routes/staffRoutes'));
    app.use('/auth', require('../routes/authRoutes'));
    app.use('/organizations', require('../routes/organizationRoutes'));
    app.use((e, req, res, next) => res.status(e.status || 500).json({ error: e.message }));
    server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await db.dropSchema(schema, { cascade: true }); await db.close(); });
  const request = async (path, org, options = {}, who = shared) => { const token = require('jsonwebtoken').sign({ user_id: who.user_id, session_version: 0 }, process.env.JWT_SECRET); const response = await fetch(origin + path, { ...options, headers: { 'content-type': 'application/json', 'x-organization-id': org.organization_id, authorization: `Bearer ${token}` } }); return { status: response.status, body: await response.json() }; };
  test('HR staff management cannot suspend or remove organization owners while two owners are active', async () => {
    const org = await models.Organization.create({ slug: 'owner-boundary', name: 'Owner boundary' });
    const staffRole = await models.Role.create({ organization_id: org.organization_id, role_key: 'staff', name: 'Staff', is_system: true });
    const adminRole = await models.Role.create({ organization_id: org.organization_id, role_key: 'admin', name: 'HR administrator', is_system: true });
    const people = [];
    for (const [name, membershipRole, role] of [['first-owner', 'owner', staffRole], ['second-owner', 'owner', staffRole], ['hr-manager', 'member', adminRole], ['regular-member', 'member', staffRole]]) {
      const user = await models.User.create({ email: `${name}@owner.test`, role_id: role.role_id });
      const membership = await models.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id, membership_role: membershipRole });
      await models.HRProfile.create({ organization_id: org.organization_id, user_id: user.user_id, membership_id: membership.membership_id, role_id: role.role_id, workforce_permissions: name === 'hr-manager' ? ['manage_staff'] : [] });
      people.push({ user, membership });
    }
    const [firstOwner, secondOwner, hrManager, regular] = people;
    const invitation = await request('/admin/workforce/invite', org, { method: 'POST', body: JSON.stringify({ email: 'new-colleague@owner.test', role_id: staffRole.role_id, first_name: 'New', last_name: 'Colleague' }) }, hrManager.user);
    assert.equal(invitation.status, 201, JSON.stringify(invitation.body));
    assert.equal(sentInvitations.at(-1).to, 'new-colleague@owner.test', 'HR manage_staff still allows ordinary member invitations');
    assert.equal((await request(`/organizations/${org.organization_id}/members`, org, {}, hrManager.user)).status, 403, 'HR grants do not grant organization management');
    for (const owner of [firstOwner, secondOwner]) {
      const suspended = await request(`/admin/workforce/users/${owner.user.user_id}`, org, { method: 'PUT', body: JSON.stringify({ is_active: false }) }, hrManager.user);
      assert.equal(suspended.status, 403, JSON.stringify(suspended.body));
      for (const suffix of ['', '/permanent']) {
        const removed = await request(`/admin/users/${owner.user.user_id}${suffix}`, org, { method: 'DELETE' }, hrManager.user);
        assert.equal(removed.status, 403, JSON.stringify(removed.body));
      }
    }
    const members = await request(`/organizations/${org.organization_id}/members`, org, {}, firstOwner.user);
    assert.equal(members.status, 200, JSON.stringify(members.body));
    assert.equal(members.body.data.members.filter((row) => row.membership_role === 'owner' && row.status === 'active').length, 2);
    const ordinaryUpdate = await request(`/admin/workforce/users/${regular.user.user_id}`, org, { method: 'PUT', body: JSON.stringify({ is_active: false }) }, hrManager.user);
    assert.equal(ordinaryUpdate.status, 200, JSON.stringify(ordinaryUpdate.body));
    const restored = await request(`/organizations/${org.organization_id}/members/${regular.membership.membership_id}`, org, { method: 'PATCH', body: JSON.stringify({ status: 'active' }) }, firstOwner.user);
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    const removed = await request(`/organizations/${org.organization_id}/members/${regular.membership.membership_id}`, org, { method: 'DELETE' }, firstOwner.user);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
  });
  test('tenant role and employment criteria drive directory filtering and pagination before serialization', async () => {
    const result = await request('/admin/users?search=EMP-1&role=admin&limit=1', a);
    assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(result.body.data.pagination.totalItems, 1);
    assert.equal(result.body.data.users[0].job_title, 'A employee'); assert.equal(result.body.data.users[0].role, 'admin');
    const other = await request('/admin/users?search=EMP-1&role=admin', b, {}, bAdministrator); assert.equal(other.status, 200); assert.equal(other.body.data.pagination.totalItems, 0);
    assert.equal((await request('/admin/users', b)).status, 403);
  });
  test('employment and membership removal in A preserve B and global account credentials', async () => {
    const update = await request(`/management/users/${employee.user_id}`, a, { method: 'PUT', body: JSON.stringify({ job_title: 'Changed in A', department_id: aDepartment.department_id }) });
    assert.equal(update.status, 200, JSON.stringify(update.body)); assert.equal(update.body.data.job_title, 'Changed in A');
    const foreignDepartment = await request(`/management/users/${employee.user_id}`, a, { method: 'PUT', body: JSON.stringify({ department_id: bDepartment.department_id }) }); assert.equal(foreignDepartment.status, 404);
    const foreignManager = await request(`/management/users/${employee.user_id}`, a, { method: 'PUT', body: JSON.stringify({ reports_to_user_id: bAdministrator.user_id }) }); assert.equal(foreignManager.status, 404);
    const other = await request('/admin/users?search=EMP-1', b, {}, bAdministrator); assert.equal(other.body.data.users[0].job_title, 'B employee');
    assert.equal((await request(`/admin/users/${employee.user_id}/permanent`, a, { method: 'DELETE' })).status, 200);
    const removed = await request('/admin/users?status=deleted&search=EMP-1', a); assert.equal(removed.body.data.users.length, 1);
    assert.equal((await request('/admin/users?search=EMP-1', b, {}, bAdministrator)).body.data.users.length, 1);
    const global = await models.User.unscoped().findByPk(employee.user_id); assert.ok(global); assert.equal(global.is_active, true); assert.equal(global.deleted_at, null); assert.equal(global.session_version, 0);
    assert.equal((await request(`/admin/users/${employee.user_id}/restore`, a, { method: 'POST', body: '{}' })).status, 200);
    const restored = await request('/admin/users?search=EMP-1', a); assert.equal(restored.body.data.users.length, 1); assert.equal(restored.body.data.users[0].job_title, 'Changed in A');
  });
  test('department bulk cleanup and settings upserts are organization scoped', async () => {
    const bProfile = await models.HRProfile.findOne({ where: { organization_id: b.organization_id, user_id: employee.user_id } }); await bProfile.update({ department_id: bDepartment.department_id });
    const workforce = await request('/admin/workforce', a); assert.equal(workforce.status, 200, JSON.stringify(workforce.body));
    assert.ok(!JSON.stringify(workforce.body).includes('B department'));
    assert.equal((await request(`/admin/departments/${aDepartment.department_id}`, a, { method: 'DELETE' })).status, 200);
    const aUser = await request('/admin/users?search=EMP-1', a); assert.equal(aUser.body.data.users[0].department_id, null);
    const bUser = await request('/admin/users?search=EMP-1', b, {}, bAdministrator); assert.equal(bUser.body.data.users[0].department_id, bDepartment.department_id);
    for (const [org, actor, prefix] of [[a, shared, 'AAA'], [b, bAdministrator, 'BBB'], [a, shared, 'AAC']]) {
      const result = await request('/admin/settings', org, { method: 'PUT', body: JSON.stringify({ settings: { EMPLOYEE_ID_PREFIX: prefix } }) }, actor); assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const settingsA = await request('/admin/settings', a); const settingsB = await request('/admin/settings', b, {}, bAdministrator);
    assert.equal(settingsA.body.data.EMPLOYEE_ID_PREFIX, 'AAC'); assert.equal(settingsB.body.data.EMPLOYEE_ID_PREFIX, 'BBB');
  });
  test('leave, expenses, invoices, KPIs, appraisals and holidays enforce organization boundaries', async () => {
    const rows = {};
    for (const [org, label] of [[a, 'A'], [b, 'B']]) {
      const common = { organization_id: org.organization_id };
      rows[label] = {
        leave: await models.LeaveRequest.create({ ...common, user_id: shared.user_id, leave_type: `${label} leave`, start_date: '2026-11-01', end_date: '2026-11-02' }),
        expense: await models.ExpenseClaim.create({ ...common, user_id: shared.user_id, category: `${label} expense`, amount: 11, expense_date: '2026-11-01' }),
        invoice: await models.Invoice.create({ ...common, submitted_by: shared.user_id, invoice_type: 'staff', invoice_number: 'SHARED-NUMBER', period: `${label} period`, amount: 12 }),
        kpi: await models.Kpi.create({ ...common, assigned_to_user_id: shared.user_id, title: `${label} KPI`, target: 'Quality', created_by: shared.user_id }),
      };
      await models.Holiday.create({ ...common, name: `${label} holiday`, date: '2027-01-01' });
    }
    for (const [path, aText, bText] of [['leave', 'A leave', 'B leave'], ['expenses', 'A expense', 'B expense'], ['invoices', 'A period', 'B period'], ['kpis', 'A KPI', 'B KPI'], ['holidays?all=true', 'A holiday', 'B holiday']]) {
      const result = await request(`/staff/${path}`, b); assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(JSON.stringify(result.body).includes(bText)); assert.ok(!JSON.stringify(result.body).includes(aText));
    }
    const ownExpenses = await request('/staff/expenses', a); // an admin claims expenses in their own organization only
    assert.equal(ownExpenses.status, 200, JSON.stringify(ownExpenses.body));
    assert.ok(JSON.stringify(ownExpenses.body).includes('A expense')); assert.ok(!JSON.stringify(ownExpenses.body).includes('B expense'));
    for (const [type, row] of [['leave', rows.B.leave], ['expense', rows.B.expense], ['invoice', rows.B.invoice]]) {
      const key = { leave: 'leave_request_id', expense: 'expense_claim_id', invoice: 'invoice_id' }[type];
      const result = await request(`/admin/workforce/approvals/${type}/${row[key]}`, a, { method: 'PUT', body: JSON.stringify({ action: 'approved' }) }); assert.equal(result.status, 404);
    }
    assert.equal((await request(`/admin/kpis/${rows.B.kpi.kpi_id}`, a, { method: 'PUT', body: JSON.stringify({ title: 'Forged' }) })).status, 404);
    assert.equal((await request(`/admin/kpis/${rows.B.kpi.kpi_id}/appraisals`, a, { method: 'POST', body: JSON.stringify({ score: 80, notes: 'Forged' }) })).status, 404);
    const foreignAssignee = await request('/admin/kpis', a, { method: 'POST', body: JSON.stringify({ assigned_to_user_id: bAdministrator.user_id, title: 'Forged', criteria: [{ id: 'quality', title: 'Quality' }] }) }); assert.equal(foreignAssignee.status, 404);
    const missingActor = await models.Invoice.create({ organization_id: a.organization_id, invoice_type: 'staff', invoice_number: 'HISTORY-NO-ACTOR', period: 'History retained', amount: 7, submitted_by: null });
    const approvals = await request('/admin/workforce', a); assert.equal(approvals.status, 200, JSON.stringify(approvals.body)); assert.ok(JSON.stringify(approvals.body).includes(missingActor.invoice_id));
  });
  test('the admin dashboard counts people, today\'s attendance and applications in its own organization only', async () => {
    const { getWorkforceMoment } = require('../utils/attendanceScheduler');
    const today = getWorkforceMoment().format('YYYY-MM-DD'), yesterday = getWorkforceMoment().subtract(1, 'day').format('YYYY-MM-DD');
    const make = async (slug) => {
      const org = await models.Organization.create({ slug, name: slug }), roles = {};
      for (const key of ['super_admin', 'admin', 'staff', 'talent']) roles[key] = await models.Role.create({ organization_id: org.organization_id, role_key: key, name: key, is_system: true });
      const add = async (name, role, { department, status = 'active', attendance, day = today, old = false } = {}) => {
        const user = await models.User.create({ email: `${name}@${slug}.test`, first_name: name, role_id: roles[role].role_id });
        const membership = await models.OrganizationMembership.create({ organization_id: org.organization_id, user_id: user.user_id, membership_role: 'member', status });
        await models.HRProfile.create({ organization_id: org.organization_id, membership_id: membership.membership_id, user_id: user.user_id, role_id: roles[role].role_id, department_id: department?.department_id, job_title: `${name} title` });
        if (old) await models.User.update({ created_at: new Date('2020-01-01') }, { where: { user_id: user.user_id }, silent: true });
        if (attendance) await models.Attendance.create({ organization_id: org.organization_id, user_id: user.user_id, work_date: day, clock_in: new Date(), status: attendance });
        return user;
      };
      return { org, add };
    };
    const home = await make('dash-home'), away = await make('dash-away');
    const sales = await models.Department.create({ organization_id: home.org.organization_id, name: 'Sales', code: 'SAL' });
    const boss = await home.add('boss', 'super_admin');
    await home.add('manager', 'admin', { attendance: 'present' });
    await home.add('seller', 'staff', { department: sales, attendance: 'completed' });
    await home.add('absentee', 'staff', { department: sales, attendance: 'absent' });
    await home.add('earlier', 'staff', { department: sales, attendance: 'present', day: yesterday, old: true }); // an old account that joined last
    await home.add('leaver', 'staff', { department: sales, status: 'suspended' });
    await home.add('candidate', 'talent');
    await away.add('outsider', 'staff', { attendance: 'present' });
    for (const [place, title, status, applications] of [[home, 'Open', 'active', ['pending', 'pending', 'reviewed', 'shortlisted', 'accepted']], [home, 'Closed', 'closed', ['rejected']], [away, 'Away', 'active', ['pending']]]) {
      const own = { organization_id: place.org.organization_id };
      const job = await models.Job.create({ ...own, title, company: 'Co', location: 'Lagos', description: title, status, posted_by: boss.user_id });
      for (const state of applications) {
        const user = await models.User.create({ email: `${randomUUID()}@applicant.test`, role_id: aRole.role_id });
        const talent = await models.Talent.create({ ...own, user_id: user.user_id });
        await models.Application.create({ ...own, job_id: job.jobs_id, job_title: title, talent_id: talent.talent_id, user_id: user.user_id, status: state });
      }
    }
    const result = await request('/admin/dashboard', home.org, {}, boss); assert.equal(result.status, 200, JSON.stringify(result.body));
    const { people, applications, statistics, recentActivity } = result.body.data;
    const { newest, working_days, ...figures } = people;
    assert.deepEqual(figures, { total: 5, inactive: 1, active: 4, present: 2, departments: [{ name: 'Sales', total: 3, present: 1 }, { name: 'Unassigned', total: 1, present: 1 }] });
    assert.deepEqual(newest.map((row) => [row.name, row.job_title, row.department, row.present]), [['earlier', 'earlier title', 'Sales', false], ['absentee', 'absentee title', 'Sales', false], ['seller', 'seller title', 'Sales', true], ['manager', 'manager title', 'Unassigned', true]]);
    assert.deepEqual(applications, { pending: 2, in_progress: 2, accepted: 1, rejected: 1 });
    const weekday = (date) => ![6, 7].includes(getWorkforceMoment(`${date}T12:00:00Z`).isoWeekday());
    assert.equal(working_days.length, 10); assert.ok(working_days.every((row) => weekday(row.date)), 'no weekends');
    assert.deepEqual(working_days.filter((row) => row.present), [[yesterday, 1], [today, 2]].filter(([date]) => weekday(date)).map(([date, present]) => ({ date, present })), 'absences, talents and other organizations are not counted');
    const byWeek = result.body.data.applicationsByWeek; assert.deepEqual([byWeek.length, byWeek.at(-1).count], [8, 6]);
    assert.equal(statistics.totalApplications, 6); assert.equal(statistics.newApplicationsThisMonth, 6); assert.equal(statistics.totalJobs, 2); assert.equal(statistics.openJobs, 1);
    assert.equal(recentActivity.recentJobs.length, 2);
    const usage = require('../services/billing/subscriptions'), { requireAccess } = usage;
    usage.requireAccess = async (id, product, { feature } = {}) => { if (['hr.recruitment', 'hr.projects'].includes(feature)) throw Object.assign(new Error('Not in the plan'), { status: 403, code: 'FEATURE_NOT_ENTITLED' }); };
    try {
      const limited = await request('/admin/dashboard', home.org, {}, boss); assert.equal(limited.status, 200, JSON.stringify(limited.body));
      assert.equal(limited.body.data.people.present, 2); assert.equal(limited.body.data.applications, null); assert.equal(limited.body.data.applicationsByWeek, null); assert.equal(limited.body.data.statistics.totalJobs, null); assert.equal(limited.body.data.statistics.totalProjects, null); assert.deepEqual(limited.body.data.recentActivity, { recentTalents: [], recentJobs: [], recentProjects: [] });
    } finally { usage.requireAccess = requireAccess; }
    const empty = await models.Organization.create({ slug: 'dash-empty', name: 'Empty' });
    const role = await models.Role.create({ organization_id: empty.organization_id, role_key: 'super_admin', name: 'Super Admin', is_system: true });
    const membership = await models.OrganizationMembership.create({ organization_id: empty.organization_id, user_id: boss.user_id, membership_role: 'owner' });
    await models.HRProfile.create({ organization_id: empty.organization_id, membership_id: membership.membership_id, user_id: boss.user_id, role_id: role.role_id });
    const none = await request('/admin/dashboard', empty, {}, boss); assert.equal(none.status, 200, JSON.stringify(none.body));
    { const { working_days: days, ...nobody } = none.body.data.people; assert.deepEqual(nobody, { total: 0, inactive: 0, active: 0, present: 0, departments: [], newest: [] }); assert.ok(days.every((row) => row.present === 0)); }
    assert.deepEqual(none.body.data.applications, { pending: 0, in_progress: 0, accepted: 0, rejected: 0 });
  });
  test('arrivals are marked early, on time or late from the organization\'s own start time, and an admin can correct someone else\'s', async (t) => {
    const put = (org, settings, who) => request('/admin/settings', org, { method: 'PUT', body: JSON.stringify({ settings }) }, who);
    for (const settings of [{ WORK_START_TIME: '9:00' }, { WORK_START_TIME: '24:00' }, { LATE_AFTER_MINUTES: -1 }, { LATE_AFTER_MINUTES: 1.5 }, { LATE_AFTER_MINUTES: '15' }]) assert.equal((await put(b, settings, bAdministrator)).status, 400, JSON.stringify(settings));
    const defaults = (await request('/admin/settings', b, {}, bAdministrator)).body.data;
    assert.deepEqual([defaults.WORK_START_TIME, defaults.LATE_AFTER_MINUTES], ['09:00', 15]);
    assert.equal((await put(b, { WORK_START_TIME: '08:00', LATE_AFTER_MINUTES: 0 }, bAdministrator)).status, 200);

    // Lagos time: 2 November 2026 is a Monday.
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-02T09:05:00+01:00') });
    const at = (time) => t.mock.timers.setTime(new Date(`${time}+01:00`).getTime());
    const clockIn = async (org, time) => { at(time); const result = await request('/staff/attendance/clock-in', org, { method: 'POST', body: '{}' }, employee); assert.equal(result.status, 201, JSON.stringify(result.body)); return result.body.data; };
    const first = await clockIn(b, '2026-11-02T08:01:00'); assert.deepEqual([first.status, first.punctuality], ['Present', 'late'], 'B starts at 08:00 with nothing allowed after it');
    assert.equal((await clockIn(a, '2026-11-02T09:15:59')).punctuality, 'on_time', 'A keeps the default start');
    const out = await request('/staff/attendance/clock-out', b, { method: 'POST', body: JSON.stringify({ work_log: 'Stock count' }) }, employee);
    assert.deepEqual([out.body.data.status, out.body.data.punctuality], ['Completed', 'late'], 'clocking out keeps the mark');
    assert.equal((await clockIn(b, '2026-11-03T07:44:00')).punctuality, 'early');
    await models.Holiday.create({ organization_id: b.organization_id, name: 'Founders day', date: '2026-11-04' });
    assert.equal((await clockIn(b, '2026-11-04T11:00:00')).punctuality, null, 'nobody was due on a holiday');
    assert.equal((await clockIn(a, '2026-11-04T11:00:00')).punctuality, 'late', 'B\'s holiday is not A\'s');
    const night = await clockIn(a, '2026-11-05T00:20:00'); assert.deepEqual([night.date, night.punctuality], ['2026-11-05', 'early'], 'just after midnight in Lagos is already the new day');
    assert.equal((await clockIn(b, '2026-11-07T11:00:00')).punctuality, null, 'nor on a Saturday');

    // The month view: that month only, with its holidays and the leave that touches it.
    await models.LeaveRequest.bulkCreate([['2026-10-30', '2026-11-02', 'approved'], ['2026-10-01', '2026-10-02', 'approved'], ['2026-11-20', '2026-11-20', 'rejected'], ['2027-01-04', '2027-01-05', 'pending']].map(([start_date, end_date, status]) => ({ organization_id: b.organization_id, user_id: employee.user_id, leave_type: 'Annual leave', start_date, end_date, status })));
    const month = (value) => request(`/staff/attendance?month=${value}`, b, {}, employee);
    const november = (await month('2026-11')).body.data;
    assert.deepEqual(november.entries.map((entry) => entry.date), ['2026-11-07', '2026-11-04', '2026-11-03', '2026-11-02']);
    assert.deepEqual([november.first, november.today, november.workday], ['2026-11-02', '2026-11-07', { start: '08:00', lateAfterMinutes: 0 }]);
    assert.deepEqual(november.holidays.filter((holiday) => holiday.date < '2026-12').map((holiday) => holiday.name), ['Founders day']);
    assert.deepEqual(november.leave.map((leave) => leave.startDate), ['2026-10-30', '2027-01-04'], 'leave in the month and still to come; never rejected or past');
    assert.deepEqual((await month('2026-10')).body.data.entries, []);
    for (const value of ['2026-13', 'november', '']) assert.equal((await month(value)).status, 400);

    at('2026-11-07T12:00:00');
    await models.LeaveRequest.bulkCreate(Array.from({ length: 5 }, (_, index) => ({ organization_id: b.organization_id, user_id: employee.user_id, leave_type: 'Annual leave', start_date: `2027-02-0${index + 1}`, end_date: `2027-02-0${index + 1}`, status: 'pending' })));
    const home = await request('/staff/dashboard', b, {}, employee); assert.equal(home.status, 200, JSON.stringify(home.body));
    assert.deepEqual(home.body.data.leave.map((leave) => leave.startDate).sort(), ['2026-10-30', '2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05'], 'the latest five, and this week\'s leave however long ago it was asked for');

    // An admin's view, filter and correction.
    const own = `/admin/users/${employee.user_id}/attendance`, patch = (path, punctuality, who = bAdministrator, org = b) => request(path, org, { method: 'PATCH', body: JSON.stringify({ punctuality }) }, who);
    const late = async () => (await request(`${own}?punctuality=late`, b, {}, bAdministrator)).body.data.entries.map((entry) => entry.attendance_id);
    assert.deepEqual(await late(), [first.id]);
    assert.equal((await request(`${own}?punctuality=never`, b, {}, bAdministrator)).status, 400);
    assert.equal((await patch(`${own}/${first.id}`, 'absent')).status, 400);
    assert.equal((await patch(`${own}/${first.id}`, 'on_time', employee)).status, 403, 'staff cannot correct marks');
    assert.equal((await patch(`${own}/${first.id}`, 'on_time', shared, a)).status, 404, 'nor can another organization\'s admin');
    assert.equal((await patch(`/admin/users/${shared.user_id}/attendance/${first.id}`, 'on_time')).status, 404, 'a record belongs to its own person');
    assert.equal((await patch(`/admin/users/${bAdministrator.user_id}/attendance/${first.id}`, 'on_time')).status, 403, 'nobody corrects their own');
    assert.equal((await patch(`/admin/users/${bAdministrator.user_id.toUpperCase()}/attendance/${first.id}`, 'on_time')).status, 403, 'however the address is typed');
    assert.equal((await patch(`${own}/${november.entries[0].id}`, 'late')).status, 409, 'a Saturday has no mark');
    assert.equal((await patch(`${own}/${first.id}`, 'on_time')).status, 200); assert.deepEqual(await late(), []);
    const audits = await models.AuditLog.findAll({ where: { action: 'attendance.arrival_corrected' } });
    assert.deepEqual(audits.map((row) => [row.organization_id, row.actor_user_id, row.changes]), [[b.organization_id, bAdministrator.user_id, { user_id: employee.user_id, work_date: '2026-11-02', punctuality: { from: 'late', to: 'on_time' } }]]);

    // Holidays for everyone take the marks away; what an admin changes becomes the organization's own.
    const marks = async () => Object.fromEntries((await month('2026-11')).body.data.entries.map((entry) => [entry.date.slice(8), entry.punctuality]));
    const holiday = async (method, id, body) => { const result = await request(`/admin/holidays${id}`, b, { method, ...(body ? { body: JSON.stringify(body) } : {}) }, bAdministrator); assert.ok([200, 201].includes(result.status), JSON.stringify(result.body)); return result.body.data; };
    assert.equal((await month('2026-11')).body.data.summary.expectedDays, 4, 'five weekdays so far, one of them a holiday');
    const optional = await holiday('POST', '', { name: 'Fun day', date: '2026-11-03', type: 'Optional' });
    assert.deepEqual(await marks(), { '02': 'on_time', '03': 'early', '04': null, '07': null });
    await models.Holiday.update({ public_holiday_id: a.organization_id, expected: true }, { where: { holiday_id: optional.holiday_id } });
    await holiday('PUT', `/${optional.holiday_id}`, { name: 'Fun day' });
    assert.equal((await models.Holiday.findByPk(optional.holiday_id)).expected, true, 'saving without a change keeps it linked');
    const changed = await holiday('PUT', `/${optional.holiday_id}`, { type: 'Public holiday' });
    assert.deepEqual([changed.public_holiday_id, changed.expected], [null, false]);
    assert.deepEqual(await marks(), { '02': 'on_time', '03': null, '04': null, '07': null });
    assert.equal((await month('2026-11')).body.data.summary.expectedDays, 3);
    await holiday('PUT', `/${optional.holiday_id}`, { date: '2026-11-02' }); assert.deepEqual(await marks(), { '02': null, '03': 'early', '04': null, '07': null });
    await holiday('PUT', `/${optional.holiday_id}`, { region: 'Lagos' }); assert.equal((await marks())['02'], 'late', 'one region is not everyone; the mark comes from the clock-in time again');
    await holiday('PUT', `/${optional.holiday_id}`, { region: '' }); assert.equal((await marks())['02'], null);
    await holiday('DELETE', `/${optional.holiday_id}`); assert.equal((await marks())['02'], 'late');
    for (const body of [{ name: 'Day', date: '2026-02-30' }, { date: '2026-11-05' }]) assert.equal((await request('/admin/holidays', b, { method: 'POST', body: JSON.stringify(body) }, bAdministrator)).status, 400);
    await models.Attendance.destroy({ where: { user_id: employee.user_id }, force: true });
  });
  test('becoming the Super Admin cancels attendance only in that organization, promotion to admin keeps it, and preferences remain independent', async () => {
    const staffRole = await models.Role.create({ organization_id: a.organization_id, role_key: 'staff', name: 'Staff', is_system: true });
    assert.equal((await request(`/admin/workforce/users/${employee.user_id}`, a, { method: 'PUT', body: JSON.stringify({ role_id: staffRole.role_id }) })).status, 200);
    const entries = [];
    for (const org of [a, b]) entries.push(await models.Attendance.create({ organization_id: org.organization_id, user_id: employee.user_id, work_date: '2026-11-21', clock_in: '2026-11-21T09:00:00Z', status: 'present', punctuality: 'late' }));
    const promoted = await request(`/admin/workforce/users/${employee.user_id}`, a, { method: 'PUT', body: JSON.stringify({ role_id: aRole.role_id }) }); assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    await entries[0].reload(); await entries[1].reload(); assert.equal(entries[0].status, 'present', 'an admin keeps their session'); assert.equal(entries[1].status, 'present');
    const superAdminRole = await models.Role.create({ organization_id: a.organization_id, role_key: 'super_admin', name: 'Super Admin', is_system: true });
    const profile = await models.HRProfile.findOne({ where: { organization_id: a.organization_id, user_id: employee.user_id } });
    await profile.update({ role_id: superAdminRole.role_id }); await entries[0].reload(); await entries[1].reload();
    assert.deepEqual([entries[0].status, entries[0].punctuality], ['cancelled', null]); assert.deepEqual([entries[1].status, entries[1].punctuality], ['present', 'late']);
    await profile.update({ role_id: aRole.role_id });
    const settingA = await request('/auth/preferences', a, { method: 'PUT', body: JSON.stringify({ notification_sound_enabled: false }) }); assert.equal(settingA.status, 200, JSON.stringify(settingA.body));
    const settingB = await request('/auth/preferences', b, { method: 'PUT', body: JSON.stringify({ notification_sound_enabled: true }) }); assert.equal(settingB.status, 200, JSON.stringify(settingB.body));
    assert.equal((await request('/auth/preferences', a)).body.data.user.notification_sound_enabled, false);
    assert.equal((await request('/auth/preferences', b)).body.data.user.notification_sound_enabled, true);
  });
}

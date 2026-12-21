// HR actions for the Stechad Assistant. Each: name, label (shown as "Looked at …"), description and input
// (JSON Schema) for the AI, allowed(actor, ctx) (the same checks as the HR routes), run(actor, input, ctx)
// -> { data, link? }. data is what the AI reads: only the fields an answer needs, never locations or file links.
const workforce = require('../workforceActions');
const { hasPermission, hasHRCapability } = require('../../utils/permissions');
const { isSuperAdmin } = require('../../utils/personalWorkforce');

const none = { type: 'object', additionalProperties: false, properties: {} };
const recent = (rows, count) => rows.slice(0, count);
// requireAccess answers null when billing isn't enforced and throws when the plan lacks the feature.
const planHas = (organizationId, feature) => require('../billing/subscriptions').requireAccess(organizationId, 'hr', { feature }).then(() => true);

const actions = [
  {
    name: 'my_attendance', label: 'your attendance',
    description: 'The person\'s attendance: today\'s status, this month\'s summary and their last 7 days (clock-in and clock-out times, hours worked, work summary).',
    input: none, suggestion: 'Am I clocked in?',
    allowed: async (actor) => !isSuperAdmin(actor), // as the attendance routes
    run: async (actor) => {
      const { entries, summary } = await workforce.attendance(actor);
      const day = ({ date, clockIn, clockOut, status, workedDuration, workLog }) => ({ date, clockIn, clockOut, status, workedDuration, workLog });
      return { data: { today: summary.today && day(summary.today), currentStatus: summary.currentStatus, thisMonth: { attendanceRate: summary.attendanceRate, daysLogged: summary.daysLogged, absentDays: summary.absentDays, expectedDays: summary.expectedDays }, last7Days: recent(entries, 7).map(day) } };
    },
  },
  {
    name: 'my_leave', label: 'your leave',
    description: 'The person\'s leave balance for this year (allowance, used, remaining days) and their 10 most recent leave requests with status.',
    input: none, suggestion: 'How many leave days do I have left?',
    allowed: async () => true,
    run: async (actor) => {
      const { requests, balance } = await workforce.leave(actor);
      return { data: { balance, requests: recent(requests, 10).map(({ type, dates, status, feedback }) => ({ type, dates, status, feedback })) } };
    },
  },
  {
    name: 'my_kpis', label: 'your KPIs',
    description: 'The KPIs assigned to the person: title, review cycle, status, success criteria and latest score.',
    input: none, suggestion: 'What are my KPIs?',
    allowed: (actor, { organizationId }) => planHas(organizationId, 'hr.performance'), // KPIs are a plan feature
    run: async (actor) => ({ data: (await workforce.kpis(actor)).map(({ title, review, status, criteria, latestScore, currentPeriod }) => ({ title, review, status, criteria, latestScore, currentPeriod: currentPeriod?.label })) }),
  },
  {
    name: 'upcoming_holidays', label: 'upcoming holidays',
    description: 'The organization\'s next 10 holidays: name, date and type.',
    input: none, suggestion: 'When is the next public holiday?',
    allowed: async () => true,
    run: async () => ({ data: recent(await workforce.holidays(), 10).map(({ name, date, type }) => ({ name, date, type })) }),
  },
  {
    name: 'my_approvals', label: 'your approval queue',
    description: 'Leave, expense and invoice requests waiting for this person\'s decision: who asked, what, status and the decisions possible.',
    input: none, suggestion: 'What is waiting for my approval?',
    allowed: async (actor) => (await Promise.all(['approve_leave', 'approve_expenses', 'verify_receipts', 'approve_invoices'].map((key) => hasPermission(actor, key)))).some(Boolean), // as GET /staff/approvals
    run: async (actor) => {
      const items = await workforce.approvalQueue(actor);
      return { data: { total: items.length, items: recent(items, 20).map(({ type, owner, item, status, actions: decisions, description }) => ({ type, owner, item, status, decisions, description })) }, link: { label: 'Open approvals', path: '/approvals' } };
    },
  },
  {
    name: 'ask_data', label: 'your organization\'s data',
    description: 'Answers a question about the organization\'s HR data in totals (headcount, leave, attendance, expenses and similar; never about one named person), using Ask your data. Pass the question in the person\'s words.',
    input: { type: 'object', additionalProperties: false, required: ['question'], properties: { question: { type: 'string' } } },
    suggestion: 'How many leave days were taken last month?',
    // The Ask your data page's checks: hr.analytics (admins before product access is enforced) and a plan with analytics and AI.
    allowed: async (actor, { organizationId }) => await hasHRCapability(actor, 'hr.analytics', ['admin', 'super_admin']) && Boolean(await require('../ai/tasks/askData').access(organizationId)),
    run: async (actor, { question }, { organizationId }) => {
      const answer = await require('../ai/tasks/askData').ask({ organizationId, userId: actor.user_id, body: { question } });
      if (!answer.supported) return { data: { answered: false, reason: answer.message, suggestions: answer.suggestions } };
      return { data: { answered: true, title: answer.title, answer: answer.answer }, link: { label: 'Open the chart', path: `/admin/ask?thread=${answer.thread_id}` } };
    },
  },
];

module.exports = { key: 'hr', actions };

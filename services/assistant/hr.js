// HR actions for the Stechad Assistant. Each: name, label (shown as "Looked at …"), description and input
// (JSON Schema) for the AI, allowed(actor, ctx) (the same checks as the HR routes), and either
// run(actor, input, ctx) -> { data, link? } for looking things up (data is what the AI reads: only the fields an
// answer needs, never locations or file links; `answer` is a saved data answer the panel shows with its chart and
// table, never sent to the AI), or propose(actor, input, ctx) -> a Confirm card for changes (8c):
// { title, lines: [[label, value]], confirm, done, request: { method, path, body, location? } }. The card is
// built from our records, never the AI's words, and nothing changes here: Confirm sends `request`, the same
// request the page's own button sends, so the route's checks, notifications and logs run as usual (Q66).
const moment = require('moment');
const workforce = require('../workforceActions');
const { hasPermission, hasHRCapability } = require('../../utils/permissions');
const { tracksAttendance } = require('../../utils/personalWorkforce');

const none = { type: 'object', additionalProperties: false, properties: {} };
const recent = (rows, count) => rows.slice(0, count);
// requireAccess answers null when billing isn't enforced and throws when the plan lacks the feature.
const planHas = (organizationId, feature) => require('../billing/subscriptions').requireAccess(organizationId, 'hr', { feature }).then(() => true);
const fail = (message) => Object.assign(new Error(message), { status: 409 }); // the AI reads the message and tells the person
const LEAVE_TYPES = ['Annual Leave', 'Sick Leave', 'Study Leave', 'Compassionate Leave']; // the leave page's options
const day = { type: 'string', description: 'YYYY-MM-DD' };
const sharesLocation = async (actor) => {
  const user = await require('../hrModels').User.findByPk(actor.user_id, { attributes: ['location_sharing_enabled'] });
  return ['Location', user?.location_sharing_enabled ? 'Sent, as with the button' : 'Not sent (location sharing is off)']; // the panel sends it on the button's rule: sharing on
};
const today = async (actor) => (await workforce.attendance(actor)).summary;
// Interval check-in needs a location and an agreement the person gives on the page, never through the Assistant.
const intervalReady = async (actor, clock) => {
  if (clock.dayEnded) throw fail(`Work ended at ${clock.workEnd} today. The person can clock in again tomorrow.`);
  if (!clock.agreed) throw fail('This organization uses Interval check-in. The person must first clock in from their Attendance page, where it explains how that works and asks them to agree.');
  const user = await require('../hrModels').User.findByPk(actor.user_id, { attributes: ['location_sharing_enabled', 'location_permission_status'] });
  if (!user?.location_sharing_enabled || user.location_permission_status !== 'granted') throw fail('Location is off, and this organization needs it to clock in. The person can turn it on from their Attendance page.');
};

const actions = [
  {
    name: 'setup_checklist', label: 'your setup checklist',
    description: 'For organization owners, admins and HR admins: what this organization has set up and what is missing (departments, holidays, people invited, line managers, leave allowances, custom roles, HR policy, AI, billing), each with a detail and the page to fix it. Suggest the first missing item that is not optional, then the rest briefly; optional items are nice to have. You cannot change anything.',
    input: none,
    suggestion: (actor, ctx) => require('./setup').suggestion(actor, ctx),
    allowed: (actor, { organizationId }) => require('./setup').canSetUp(actor, organizationId),
    run: (actor, input, ctx) => require('./setup').setup(actor, input, ctx),
  },
  {
    name: 'ask_data', label: 'your organization\'s data',
    description: 'Answers a question about the organization\'s HR data in totals (headcount, leave, attendance, expenses, hiring and similar; never about one named person). The person sees the chart and table under your reply, so keep your reply to the main finding. Pass one standalone question in the person\'s words, including any period, grouping or filter from earlier in the conversation (for example "Leave days by department this year"); ask again for a follow-up.',
    input: { type: 'object', additionalProperties: false, required: ['question'], properties: { question: { type: 'string' } } },
    suggestion: 'How many leave days were taken last month?',
    // The Ask your data page's checks: hr.analytics (admins before product access is enforced) and a plan with analytics and AI.
    allowed: async (actor, { organizationId }) => await hasHRCapability(actor, 'hr.analytics', ['admin', 'super_admin']) && Boolean(await require('../ai/tasks/askData').access(organizationId)),
    run: async (actor, { question }, { organizationId }) => {
      const answer = await require('../ai/tasks/askData').ask({ organizationId, userId: actor.user_id, body: { question } });
      if (!answer.supported) return { data: { answered: false, reason: answer.message, suggestions: answer.suggestions } };
      // Each question is its own saved answer (Q73). The panel shows its chart and table; Data answers sits in the
      // admin area, so "Open full size" is offered only to people who can open it (Q70).
      const canOpen = await hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']);
      const { thread_id, entry, question: asked, title, answer: summary, chart, plan, explanation, result } = answer;
      return { data: { answered: true, title, answer: summary }, answer: { thread_id, entry, question: asked, title, answer: summary, chart, plan, explanation, result, full_size: canOpen } };
    },
  },
  {
    name: 'my_attendance', label: 'your attendance',
    description: 'The person\'s attendance: today\'s status, this month\'s summary and their last 7 days (clock-in and clock-out times, arrival early, on_time or late, hours worked, work summary).',
    input: none, suggestion: 'Am I clocked in?',
    allowed: async (actor) => tracksAttendance(actor), // as the attendance routes
    run: async (actor) => {
      const { entries, summary } = await workforce.attendance(actor);
      const day = ({ date, clockIn, clockOut, status, punctuality, workedDuration, workLog, sessions }) => ({ date, clockIn, clockOut, status, arrival: punctuality, workedDuration, workLog, ...(sessions && { sessions: sessions.length }) });
      return { data: { today: summary.today && day(summary.today), currentStatus: summary.currentStatus, thisMonth: { attendanceRate: summary.attendanceRate, daysLogged: summary.daysLogged, absentDays: summary.absentDays, expectedDays: summary.expectedDays }, last7Days: recent(entries, 7).map(day) } };
    },
  },
  {
    name: 'attendance_check', label: 'attendance patterns',
    description: 'Checks attendance in a month against fixed rules: late (marked late against the organization\'s start time) on 3 or more days, 2 or more automatic or forgotten clock-outs, absences (weekdays with no record that are not a holiday or approved leave), days under 4 or over 12 hours, and work on weekends or holidays (a note, not a problem). Leave person empty for the person themselves, or give a name; set everyone to true for their direct reports, or for HR admins the people with the most flags in the organization. month is YYYY-MM, default this month. Explain only what is flagged, plainly and in order of importance; never judge, guess reasons or rate the person.',
    input: { type: 'object', additionalProperties: false, properties: { person: { type: 'string' }, everyone: { type: 'boolean' }, month: { type: 'string', description: 'YYYY-MM' } } },
    suggestion: 'Anything unusual in my attendance this month?',
    allowed: async (actor) => tracksAttendance(actor) || await hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']), // who may be checked is decided per person inside (Q3)
    run: async (actor, input) => ({ data: await require('./attendance').check(actor, input) }),
  },
  {
    name: 'work_summary', label: 'work summaries',
    description: 'A month of the daily work summaries written at clock-out, for a recap (default last month; month is YYYY-MM). Leave person empty for the person themselves, or give the name of a direct report (HR admins: anyone). Write: days worked and total hours, then 3 to 5 bullets of the main work and themes, then the days with no work summary. Neutral and factual; never rate or judge performance. Use the third person about someone else.',
    input: { type: 'object', additionalProperties: false, properties: { person: { type: 'string' }, month: { type: 'string', description: 'YYYY-MM' } } },
    suggestion: 'Summarise my work last month',
    allowed: async (actor) => tracksAttendance(actor) || await hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']),
    run: async (actor, input) => ({ data: await require('./attendance').summaries(actor, input) }),
  },
  {
    name: 'email_work_report', label: 'emailing your work report',
    description: 'Changes: drafts the person\'s own monthly work report from their work summaries and shows a Confirm card to email it as a PDF to their line manager, or to an address they give (the manager is then copied); they are always copied. month is YYYY-MM, default last month. Put any work context the person gave in this conversation (projects, results, things the summaries miss) in notes, in their words; never add your own. to_email only when they give an address. To change the wording, call it again with their request added to notes.',
    input: { type: 'object', additionalProperties: false, properties: { month: { type: 'string', description: 'YYYY-MM' }, notes: { type: 'string', maxLength: 2000 }, to_email: { type: 'string' } } },
    allowed: async (actor) => tracksAttendance(actor),
    propose: (actor, input, ctx) => require('../workReport').draft(actor, input, ctx),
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
    name: 'hr_policy', label: 'your HR policy',
    description: 'The organization\'s HR policy text (markdown, its own words), the person\'s leave balance and the next holidays (expected: true means the date is not confirmed yet). Use it for any question about rules, entitlements or procedures (leave, sick days, working hours, expenses, conduct). Answer only from the policy and these records and name the section you used ("Under Leave, ..."). If the policy does not cover it, say "Your HR policy doesn\'t cover this" and suggest asking HR; never guess or use general knowledge.',
    input: none, suggestion: 'What does our policy say about sick leave?',
    allowed: async () => true,
    maxResult: 24000, // the whole policy (up to 20,000 characters) with the leave balance and holidays
    run: (actor, input, ctx) => require('./policy').read(actor, ctx),
  },
  {
    name: 'explain_access', label: 'roles and permissions',
    description: 'Explains access from the organization\'s role and permission records. No input: the person\'s own role and permissions, and for HR admins every role with its permissions and head count (for "who can approve expenses?"). person: a name (HR admins only, anyone else can ask about themselves). role: a role name, for "what can a Manager do?". Answer from these records only. To suggest a change, say it in words ("give Team Leads the Approve leave permission"); you cannot change roles or permissions.',
    input: { type: 'object', additionalProperties: false, properties: { person: { type: 'string' }, role: { type: 'string' } } },
    suggestion: 'What can I do in Stechad?',
    allowed: async () => true,
    run: (actor, input) => require('./admin').access(actor, input),
  },
  {
    name: 'explain_audit_log', label: 'the audit log',
    description: 'Reads this organization\'s audit log (last 90 days, newest first, up to 50 entries) for HR admins: who did what, to whom, when, with old and new values. Filters: person (actor or the person affected), action (words such as "role", "leave", "settings", "invited"), from and to (YYYY-MM-DD). Explain in plain words and never invent entries; if more_exist is true, say there are more and suggest narrowing it.',
    input: { type: 'object', additionalProperties: false, properties: { person: { type: 'string' }, action: { type: 'string' }, from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' } } },
    allowed: async (actor) => hasHRCapability(actor, 'hr.admin', ['admin', 'super_admin']),
    run: (actor, input) => require('./admin').audit(actor, input),
  },
  {
    name: 'project_status', label: 'project status',
    description: 'For admins and people who manage projects: how their open projects are doing. Fixed rules have already flagged each project as overdue, behind or stalled (the rules are in the data); on hold projects are listed apart, and on_track counts the rest. Lead with what needs attention (overdue first, then behind, then stalled), naming each project with its deadline and progress, then say how many are on track. Do not judge projects yourself beyond these flags. You cannot change anything.',
    input: none, suggestion: 'How are my projects doing?',
    allowed: async (actor, { organizationId }) => await require('./projects').canSee(actor) && planHas(organizationId, 'hr.projects'),
    run: (actor) => require('./projects').status(actor),
  },
  {
    name: 'upcoming_holidays', label: 'upcoming holidays',
    description: 'The organization\'s next 10 holidays: name, date, type and expected. expected: true means the government has not confirmed the date yet, so say that it is only expected.',
    input: none, suggestion: 'When is the next public holiday?',
    allowed: async () => true,
    run: async () => ({ data: recent(await workforce.holidays(), 10).map(({ name, date, type, expected }) => ({ name, date, type, expected })) }),
  },
  {
    name: 'my_approvals', label: 'your approval queue',
    description: 'Leave, expense and invoice requests waiting for this person\'s decision: who asked, what, status and the decisions possible.',
    input: none, suggestion: 'What is waiting for my approval?',
    allowed: async (actor) => (await Promise.all(['approve_leave', 'approve_expenses', 'verify_receipts', 'approve_invoices'].map((key) => hasPermission(actor, key)))).some(Boolean), // as GET /staff/approvals
    run: async (actor) => {
      const items = await workforce.approvalQueue(actor);
      return { data: { total: items.length, items: recent(items, 20).map(({ id, type, owner, item, status, actions: decisions, description }) => ({ id, type, owner, item, status, decisions, description })) }, link: { label: 'Open approvals', path: '/approvals' } };
    },
  },
  {
    name: 'clock_in', label: 'clocking in',
    description: 'Changes: clocks the person in for today. Shows them a Confirm card; nothing happens until they confirm.',
    input: none,
    allowed: async (actor) => tracksAttendance(actor), // as the clock-in route
    propose: async (actor) => {
      const { today: entry, clock } = await today(actor), back = Boolean(entry?.sessions && !entry.isOpen);
      if (entry?.clockIn && !back) throw fail(entry.isOpen ? 'The person is already clocked in.' : 'The person has already clocked in today.');
      if (clock.type === 'interval') await intervalReady(actor, clock);
      return { title: back ? 'Clock back in' : 'Clock in', lines: [['When', `Now (${require('../../utils/attendanceScheduler').getWorkforceMoment().format('HH:mm')})`], await sharesLocation(actor)], confirm: back ? 'Clock back in' : 'Clock in', done: 'You\'re clocked in.', request: { method: 'post', path: 'staff/attendance/clock-in', body: {}, location: true } };
    },
  },
  {
    name: 'clock_out', label: 'clocking out',
    description: 'Changes: clocks the person out for today with their work summary, which is required: if they have not said what they worked on today, ask them first and use their own words. Shows a Confirm card.',
    input: { type: 'object', additionalProperties: false, required: ['work_summary'], properties: { work_summary: { type: 'string', minLength: 1, maxLength: 2000 } } },
    allowed: async (actor) => tracksAttendance(actor),
    propose: async (actor, { work_summary }) => {
      const said = work_summary.trim();
      if (!said) throw fail('A work summary is required: ask the person what they worked on today.');
      const { today: entry } = await today(actor);
      if (!entry?.clockIn) throw fail('The person has not clocked in today.');
      if (!entry.isOpen) throw fail(entry.sessions ? 'The person is not clocked in right now.' : 'The person has already clocked out today.');
      const summary = entry.workLog ? `${entry.workLog}\n${said}` : said; // the day has one summary, and an earlier session may have started it
      return { title: 'Clock out', lines: [['Clocked in', entry.clockIn], ['Work summary', summary], await sharesLocation(actor)], confirm: 'Clock out', done: 'You\'re clocked out and your work summary is saved.', request: { method: 'post', path: 'staff/attendance/clock-out', body: { work_log: summary }, location: true } };
    },
  },
  {
    name: 'request_leave', label: 'requesting leave',
    description: `Changes: sends a leave request for the person. Types: ${LEAVE_TYPES.join(', ')}. Ask for the type and dates if they are not clear. Shows a Confirm card.`,
    input: { type: 'object', additionalProperties: false, required: ['leave_type', 'start_date', 'end_date'], properties: { leave_type: { type: 'string', enum: LEAVE_TYPES }, start_date: day, end_date: day, reason: { type: 'string', maxLength: 1000 } } },
    allowed: async () => true, // as the leave route
    propose: async (actor, { leave_type, start_date, end_date, reason = '' }) => {
      const start = moment(start_date, 'YYYY-MM-DD', true), end = moment(end_date, 'YYYY-MM-DD', true);
      if (!start.isValid() || !end.isValid()) throw fail('Leave dates must be real dates in YYYY-MM-DD.');
      if (end.isBefore(start)) throw fail('The end date is before the start date.');
      const days = end.diff(start, 'days') + 1; // counted as the leave balance counts them
      const dates = start_date === end_date ? start.format('D MMM YYYY') : `${start.format('D MMM YYYY')} – ${end.format('D MMM YYYY')}`;
      return { title: 'Request leave', lines: [['Type', leave_type], ['Dates', `${dates} (${days} day${days === 1 ? '' : 's'})`], ...(reason.trim() ? [['Reason', reason.trim()]] : [])], confirm: 'Send request', done: 'Your leave request is sent for approval.', request: { method: 'post', path: 'staff/leave', body: { leave_type, start_date, end_date, reason: reason.trim() } } };
    },
  },
  {
    name: 'decide_leave', label: 'leave decisions',
    description: 'Changes: approves or rejects a leave request waiting for this person, with an optional note. Use the id from my_approvals. Only leave: expenses and invoices are decided on the approvals page. Shows a Confirm card.',
    input: { type: 'object', additionalProperties: false, required: ['request_id', 'decision'], properties: { request_id: { type: 'string' }, decision: { type: 'string', enum: ['approved', 'rejected'] }, note: { type: 'string', maxLength: 1000 } } },
    allowed: (actor) => hasPermission(actor, 'approve_leave'), // as the approval route for leave
    propose: async (actor, { request_id, decision, note = '' }) => {
      const item = (await workforce.approvalQueue(actor)).find((entry) => entry.type === 'leave' && entry.id === request_id);
      if (!item) throw fail('That leave request is not waiting for this person. Look at my_approvals for the ids.');
      const verb = decision === 'approved' ? 'Approve' : 'Reject';
      return { title: `${verb} leave`, lines: [['From', item.owner], ['Leave', item.item], ...(item.description ? [['Their reason', item.description]] : []), ...(note.trim() ? [['Your note', note.trim()]] : [])], confirm: verb, done: `Leave ${decision}. ${item.owner} has been told.`, request: { method: 'put', path: `staff/approvals/leave/${request_id}`, body: { action: decision, notes: note.trim() } } };
    },
  },
];

module.exports = { key: 'hr', actions };

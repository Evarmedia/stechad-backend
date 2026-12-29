// What "Ask your data" can answer: per HR area, the measures it can count or add up, the groupings
// it can break them down by, and the date each measure is placed on. Everything is fixed SQL; the AI
// only picks keys from this catalog. Groupings never name a person, so no person's data reaches a
// provider: department, role, category, status, type, job, project and time only.
//
// `person` marks areas built from staff members' own records: there, a value from fewer than
// MIN_PEOPLE people is hidden once the question is grouped, split or filtered.
//
// SQL fragments use the alias of their area's main table. `:org` is always bound, and every joined
// table is matched on organization_id too.

// A person's department and role in this organization, joined from their HR profile.
const profile = (alias) => `LEFT JOIN {hr_profiles} hp ON hp.organization_id = ${alias}.organization_id AND hp.user_id = ${alias}.user_id
  LEFT JOIN {departments} dep ON dep.organization_id = ${alias}.organization_id AND dep.department_id = hp.department_id`;
const department = { label: 'Department', sql: "COALESCE(dep.name, 'No department')", values: true };
const label = (column, fallback = 'Not set') => `COALESCE(NULLIF(INITCAP(REPLACE(${column}::text, '_', ' ')), ''), '${fallback}')`;

const AREAS = {
  people: {
    label: 'People', feature: 'hr.core',
    from: `{hr_profiles} hp JOIN {organization_memberships} mem ON mem.organization_id = hp.organization_id AND mem.user_id = hp.user_id
      LEFT JOIN {departments} dep ON dep.organization_id = hp.organization_id AND dep.department_id = hp.department_id
      LEFT JOIN {roles} rol ON rol.organization_id = hp.organization_id AND rol.role_id = hp.role_id`,
    table: 'hp', person: 'hp.user_id',
    metrics: {
      headcount: { label: 'Headcount', sql: 'COUNT(*)', where: "hp.archived_at IS NULL AND hp.deleted_at IS NULL AND mem.status = 'active'", snapshot: true },
      joiners: { label: 'Joiners', sql: 'COUNT(*)', date: 'hp.hire_date' },
      leavers: { label: 'Leavers', sql: 'COUNT(*)', date: 'COALESCE(hp.deleted_at, hp.archived_at)' },
    },
    dimensions: { department, role: { label: 'Role', sql: "COALESCE(rol.name, 'No role')", values: true }, employment_type: { label: 'Employment type', sql: label('hp.employment_type') } },
    suggestions: ['How many people are in each department?', 'How many people joined each month this year?'],
  },
  attendance: {
    label: 'Attendance', feature: 'hr.core', from: `{attendance_entries} att ${profile('att')}`, table: 'att', person: 'att.user_id',
    metrics: {
      days_present: { label: 'Days present', sql: 'COUNT(*)', where: "att.status IN ('present', 'late', 'completed')", date: 'att.work_date' },
      late_arrivals: { label: 'Late arrivals', sql: 'COUNT(*)', where: "att.status = 'late'", date: 'att.work_date' },
      absences: { label: 'Absences', sql: 'COUNT(*)', where: "att.status = 'absent'", date: 'att.work_date' },
    },
    dimensions: { department, status: { label: 'Status', sql: label('att.status') } },
    suggestions: ['Which departments had the most late arrivals in the last 3 months?'],
  },
  leave: {
    label: 'Leave', feature: 'hr.core', from: `{leave_requests} lea ${profile('lea')}`, table: 'lea', person: 'lea.user_id', settled: 'lea.status',
    metrics: {
      requests: { label: 'Leave requests', sql: 'COUNT(*)', date: 'lea.start_date' },
      days: { label: 'Leave days', sql: 'SUM(lea.end_date - lea.start_date + 1)', date: 'lea.start_date', unit: 'days' },
    },
    dimensions: { department, leave_type: { label: 'Leave type', sql: label('lea.leave_type'), values: true }, status: { label: 'Status', sql: label('lea.status') } },
    suggestions: ['How many leave days were taken by department this year?'],
  },
  expenses: {
    label: 'Expenses', feature: 'hr.core', from: `{expense_claims} exp ${profile('exp')}`, table: 'exp', person: 'exp.user_id', settled: 'exp.status',
    metrics: {
      amount: { label: 'Amount claimed', sql: 'SUM(exp.amount)', date: 'exp.expense_date', currency: 'exp.currency' },
      claims: { label: 'Expense claims', sql: 'COUNT(*)', date: 'exp.expense_date' },
    },
    dimensions: { department, category: { label: 'Category', sql: "COALESCE(NULLIF(exp.category, ''), 'Other')", values: true }, status: { label: 'Status', sql: label('exp.status') }, currency: { label: 'Currency', sql: 'exp.currency', values: true } },
    suggestions: ['What did we spend on expenses by category this year?', 'How have expense claims changed month by month?'],
  },
  invoices: {
    label: 'Invoices', feature: 'hr.core', from: '{invoices} inv', table: 'inv', settled: 'inv.status',
    metrics: {
      amount: { label: 'Invoiced amount', sql: 'SUM(inv.amount)', date: 'inv.created_at', currency: 'inv.currency' },
      invoices: { label: 'Invoices', sql: 'COUNT(*)', date: 'inv.created_at' },
    },
    dimensions: { status: { label: 'Status', sql: label('inv.status') }, invoice_type: { label: 'Invoice type', sql: label('inv.invoice_type') }, currency: { label: 'Currency', sql: 'inv.currency', values: true } },
    suggestions: ['How much was invoiced each month, by status?'],
  },
  jobs: {
    label: 'Jobs', feature: 'hr.recruitment', from: '{jobs} job', table: 'job',
    metrics: {
      jobs: { label: 'Jobs posted', sql: 'COUNT(*)', date: 'COALESCE(job.posted_at, job.created_at)' },
      openings: { label: 'Openings', sql: 'SUM(COALESCE(job.openings, 1))', date: 'COALESCE(job.posted_at, job.created_at)' },
    },
    dimensions: { status: { label: 'Status', sql: label('job.status') }, job_type: { label: 'Job type', sql: label('job.job_type') }, experience_level: { label: 'Experience level', sql: label('job.experience_level') } },
    suggestions: ['How many jobs did we post each month?'],
  },
  applications: {
    label: 'Applications', feature: 'hr.recruitment',
    from: '{applications} app LEFT JOIN {jobs} job ON job.organization_id = app.organization_id AND job.jobs_id = app.job_id', table: 'app',
    metrics: { applications: { label: 'Applications', sql: 'COUNT(*)', date: 'COALESCE(app.applied_at, app.created_at)' } },
    dimensions: { status: { label: 'Stage', sql: label('app.status') }, job: { label: 'Job', sql: "COALESCE(job.title, app.job_title, 'Unknown job')", values: true } },
    suggestions: ['Which jobs got the most applications?', 'How many applications are at each stage?'],
  },
  interviews: {
    label: 'Interviews', feature: 'hr.recruitment',
    from: '{interviews} itv LEFT JOIN {jobs} job ON job.organization_id = itv.organization_id AND job.jobs_id = itv.job_id', table: 'itv',
    metrics: { interviews: { label: 'Interviews', sql: 'COUNT(*)', date: 'itv.date_time' } },
    dimensions: { status: { label: 'Status', sql: label('itv.status') }, job: { label: 'Job', sql: "COALESCE(job.title, itv.job_title, 'Unknown job')", values: true } },
    suggestions: ['How many interviews were held each month?'],
  },
  talent_pool: {
    label: 'Talent pool', feature: 'hr.core', from: '{talents} tal', table: 'tal',
    metrics: { talents: { label: 'Talent pool members', sql: 'COUNT(*)', date: 'COALESCE(tal.consented_at, tal.created_at)' } },
    dimensions: {
      pool_status: { label: 'Pool status', sql: label('tal.pool_status', 'Legacy') },
      vetted: { label: 'Vetted', sql: "CASE WHEN tal.is_vetted THEN 'Vetted' ELSE 'Not vetted' END" },
      availability: { label: 'Availability', sql: label('tal.availability') },
      skill_level: { label: 'Skill level', sql: label('tal.skill_level') },
    },
    suggestions: ['How many people joined the talent pool each month, vetted or not?'],
  },
  projects: {
    label: 'Projects', feature: 'hr.projects', table: 'prj',
    from: `{projects} prj LEFT JOIN (SELECT projects_id, COUNT(*) AS assigned FROM {talent_project} WHERE organization_id = :org GROUP BY projects_id) tpc ON tpc.projects_id = prj.projects_id`,
    metrics: {
      projects: { label: 'Projects', sql: 'COUNT(*)', date: 'prj.created_at' },
      talent_assigned: { label: 'People assigned', sql: 'SUM(COALESCE(tpc.assigned, 0))', date: 'prj.created_at' },
      average_progress: { label: 'Average progress (%)', sql: 'ROUND(AVG(prj.progress)::numeric, 1)', date: 'prj.created_at', average: true },
    },
    dimensions: { status: { label: 'Status', sql: label('prj.status') }, priority: { label: 'Priority', sql: label('prj.priority') } },
    suggestions: ['How many projects are in each status?'],
  },
  performance: {
    label: 'Performance', feature: 'hr.performance',
    from: `{kpi_appraisals} apr JOIN {kpis} kpi ON kpi.organization_id = apr.organization_id AND kpi.kpi_id = apr.kpi_id
      LEFT JOIN {hr_profiles} hp ON hp.organization_id = kpi.organization_id AND hp.user_id = kpi.assigned_to_user_id
      LEFT JOIN {departments} dep ON dep.organization_id = kpi.organization_id AND dep.department_id = hp.department_id`, table: 'apr', person: 'kpi.assigned_to_user_id',
    metrics: {
      appraisals: { label: 'Appraisals', sql: 'COUNT(*)', date: 'apr.created_at' },
      average_score: { label: 'Average score', sql: 'ROUND(AVG(apr.overall_score)::numeric, 2)', date: 'apr.created_at', average: true },
    },
    dimensions: { department, period: { label: 'Appraisal period', sql: "COALESCE(apr.period_label, 'Unlabelled')", values: true } },
    suggestions: ['What is the average appraisal score by department?'],
  },
};
// Time groupings, for trends.
const TIME = { month: 'Month', quarter: 'Quarter' };

module.exports = { AREAS, TIME };

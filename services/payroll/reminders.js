// The payday reminder (docs/payroll.md, "Payday reminder"): three days before payday and on the day, to everyone who
// can prepare payroll, while that month's payroll hasn't been submitted.
const { Op } = require('sequelize');
const db = require('../../config/database');
const { getWorkforceMoment } = require('../../utils/attendanceScheduler');
const { afterCommit } = require('../../utils/events');
const { runWithoutTenant } = require('../tenantContext');
const access = require('./access');
const notices = require('./notices');
const people = require('./people');
const runs = require('./runs');

const models = () => require('../../models');
const PATH = '/admin/payroll/runs', FROM_HOUR = 8;

async function remind({ organization_id: organizationId, name }, today, day, away) {
  const period = day.format('YYYY-MM'), when = away ? `in ${away} days` : 'today', month = runs.monthName(period);
  await db.transaction(async (transaction) => {
    if (await models().PayrollRun.count({ where: { organization_id: organizationId, period, status: { [Op.notIn]: ['draft', 'cancelled'] } }, transaction })) return;
    if (!(await require('../billing/subscriptions').enabledFeatures(organizationId, transaction)).includes(access.FEATURE)) return;
    // Whichever server process moves the date sends it.
    const [ours] = await models().PayrollWallet.update({ reminded_on: today }, { where: { organization_id: organizationId, status: 'active', [Op.or]: [{ reminded_on: null }, { reminded_on: { [Op.lt]: today } }] }, transaction });
    if (!ours) return;
    const holders = await access.holdersOf(organizationId, ['prepare'], null, transaction), message = `Payday is ${away ? `on ${day.format('D MMMM')}` : 'today'} and the payroll for ${month} hasn't been submitted.`;
    await access.notify(organizationId, holders, { title: `Payday is ${when}`, message, path: PATH, kind: 'payroll.payday_reminder' }, transaction);
    const users = await models().User.unscoped().findAll({ where: { user_id: holders }, attributes: ['email', 'first_name'], transaction });
    afterCommit(transaction, async () => { for (const user of users) await notices.email(user, name, { subject: `Payday at ${name} is ${when}`, heading: `Payday is ${when}`, message, detail: 'Open Payroll to prepare it and send it for approval.' }, PATH); });
  });
}
async function run(now = getWorkforceMoment()) {
  if (now.hour() < FROM_HOUR || !await access.platformEnabled()) return;
  const today = now.format('YYYY-MM-DD');
  const open = await people.select(`SELECT w.organization_id, o.name, COALESCE(s.payday, 28) AS payday FROM ${people.table('payroll_wallets')} w JOIN ${people.table('organizations')} o ON o.organization_id = w.organization_id AND o.status = 'active'
    LEFT JOIN ${people.table('payroll_organization_settings')} s ON s.organization_id = w.organization_id WHERE w.status = 'active' AND w.reminded_on IS DISTINCT FROM :today`, { today });
  for (const away of [0, 3]) {
    const day = now.clone().add(away, 'days');
    // Payday 31 is the last day of a shorter month.
    for (const organization of open.filter(({ payday }) => Math.min(payday, day.daysInMonth()) === day.date())) await remind(organization, today, day, away).catch((error) => console.error('Payday reminder failed:', error.name, error.message));
  }
}
function startScheduler() {
  const tick = () => runWithoutTenant(() => run()).catch((error) => console.error('Payday reminders failed:', error.name, error.message));
  const timer = setInterval(tick, 60 * 60000); timer.unref(); void tick(); return timer;
}

module.exports = { run, startScheduler };

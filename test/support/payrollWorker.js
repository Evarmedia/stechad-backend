// A second server process for test/payroll-payments.integration.test.js: one round of paying, on the test's schema and
// its stand-in for Fairsure. `die` kills it for real (SIGKILL) at one point of the first payment it sends:
// `before` the call, `during` it, or `after` Fairsure answered and before anything is recorded.
const [url, schema, die] = process.argv.slice(2);
const { Sequelize } = require('sequelize');
const db = new Sequelize(url, { schema, logging: false, pool: { max: 2, min: 0 } }); db.schema = schema;
db.afterDefine((model) => { model.options.schema = schema; });
const stub = (name, exports) => { const file = require.resolve(name); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
stub('../../config/database', db); stub('../../utils/sendEmail', async () => {});
stub('../../config/gcpStorage', { bucket: {} });
require('../../models');
const fairsure = require('../../services/payroll/fairsure'), { payout } = fairsure;
const kill = () => process.kill(process.pid, 'SIGKILL');
if (die) fairsure.payout = async (order) => {
  if (die === 'before') { kill(); return new Promise(() => {}); }
  if (die === 'during') setTimeout(kill, 250);
  await payout(order); kill(); return new Promise(() => {});
};
require('../../services/payroll/payments').kick().then(() => db.close());

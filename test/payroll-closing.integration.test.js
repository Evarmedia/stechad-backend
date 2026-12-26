// Closing and erasing organizations and accounts that used Payroll, and what exports hold (docs/payroll.md, slice 5):
// no money is ever left where nobody can reach it, and nobody's bank details leave with someone else's file.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll closing HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  let h, m, purge;
  before(async () => {
    h = await require('./support/payrollHarness').start(url, 'closing'); ({ m } = h); purge = require('../services/organizationPurge');
    const operator = await h.identity('Ope', 'Rator'); await m.PlatformRoleGrant.create({ user_id: operator.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key: 'platform_super_admin' } })).role_id }); h.operator = operator;
  });
  after(() => h.stop());
  const owned = (c, action, body) => h.call(`/organizations/${c.id}/${action}`, { as: c.owner, body });
  const statusOf = async (c) => (await m.Organization.findByPk(c.id)).status;
  const deactivate = (c) => owned(c, 'deactivate', { confirmation: `deactivate ${c.organization.slug}` });
  const walletOf = (c) => m.PayrollWallet.findByPk(c.id);
  async function codeToDelete(c) { await h.minuteLater(); await h.ok(owned(c, 'deletion-code', { confirmation: `delete ${c.organization.slug}` })); return h.codeTo(c.owner); }
  const remove = (c, code) => owned(c, 'delete', { confirmation: `delete ${c.organization.slug}`, code });
  const expire = (c) => m.Organization.update({ purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: c.id } });
  async function erase(c) { await h.ok(deactivate(c)); await h.ok(remove(c, await codeToDelete(c))); await expire(c); return purge.runDue(); }
  async function eventually(read, expected) { for (let i = 0; i < 100; i += 1) { if (await read() === expected) return; await new Promise((resolve) => { setTimeout(resolve, 20); }); } assert.equal(await read(), expected); }

  test('an organization is not deactivated or deleted while its wallet holds money, a payment is unfinished or Fairsure says nothing', async () => {
    const c = await h.company({ staff: 1 }), [ada] = c.staff; c.wallet.balance = 10001;
    // Who may do it and the typed words come first, so nobody else learns about the wallet.
    await h.refused(h.call(`/organizations/${c.id}/deactivate`, { as: c.preparer, body: { confirmation: 'x' } }), 403, 'ORGANIZATION_OWNER_REQUIRED');
    await h.refused(owned(c, 'deactivate', { confirmation: 'x' }), 400, 'CONFIRMATION_MISMATCH');
    assert.match((await h.refused(deactivate(c), 409, 'PAYROLL_WALLET_NOT_EMPTY')).message, /Withdraw it/);
    c.wallet.down = true; assert.match((await h.refused(deactivate(c), 502, 'PAYROLL_PROVIDER_UNAVAILABLE')).message, /Try again/); c.wallet.down = false;
    await (await walletOf(c)).update({ status: 'frozen' }); assert.match((await h.refused(deactivate(c), 409, 'PAYROLL_WALLET_NOT_EMPTY')).message, /Contact STECHAD/); await (await walletOf(c)).update({ status: 'active' });
    // A payment on its way: the money has left the wallet, and may still come back.
    c.wallet.balance = h.NET + h.FEE; h.transfers.set(ada.account, ['PENDING']);
    const run = await h.submitted(c); await h.approve(c, run); await require('../services/payroll/payments').kick(); assert.equal(c.wallet.balance, 0);
    await h.refused(deactivate(c), 409, 'PAYROLL_PAYMENTS_UNFINISHED'); assert.equal(await statusOf(c), 'active');
    h.become([...h.records.values()].at(-1), 'SUCCESS'); await h.finish(c); c.wallet.balance = 10000;
    // A payment that settles between asking Fairsure and closing makes the balance old.
    const wallets = require('../services/payroll/wallets'), { state } = wallets;
    wallets.state = async (id) => { const now = await state(id); await m.PayrollPayment.update({ settled_at: new Date() }, { where: { organization_id: c.id } }); return now; };
    try { await h.refused(deactivate(c), 409, 'PAYROLL_PAYMENTS_UNFINISHED'); } finally { wallets.state = state; }
    await h.ok(deactivate(c)); assert.equal(await statusOf(c), 'deactivated');
    // The bank returns the salary afterwards: it is still followed, and stops the deletion without using up the code.
    const code = await codeToDelete(c); await h.bounce(run, ada); assert.equal((await h.slipOf(run, ada)).paid_at, null);
    await h.refused(remove(c, code), 409, 'PAYROLL_WALLET_NOT_EMPTY'); c.wallet.down = true; await h.refused(remove(c, code), 502, 'PAYROLL_PROVIDER_UNAVAILABLE'); c.wallet.down = false; assert.equal(await statusOf(c), 'deactivated');
    c.wallet.balance = 0; await h.ok(remove(c, code)); assert.equal(await statusOf(c), 'archived');
  });

  test('a payroll on hold: closing, withdrawing and the next payroll say why, and who can end it', async () => {
    const c = await h.company({ staff: 1, balance: 60000000 }), [ada] = c.staff, payments = require('../services/payroll/payments'), run = await h.submitted(c), next = await h.submitted(c, '2027-01'), { kick } = payments;
    const says = async (expected) => {
      assert.match((await h.refused(deactivate(c), 409, 'PAYROLL_PAYMENTS_UNFINISHED')).message, expected);
      const { blockers } = await h.refused(c.at('/withdrawals', c.preparer, { amount_minor: 1000 }), 409, 'PAYROLL_WITHDRAWAL_BLOCKED'); assert.match(blockers.find((each) => each.code === 'payments_unfinished').message, expected);
      assert.match((await h.ok(c.at(`/runs/${next.id}/approval`, c.approver))).blockers.find((each) => each.code === 'payments_unfinished').message, expected);
    };
    payments.kick = async () => {}; try { await h.approve(c, run); } finally { payments.kick = kick; }
    await says(/^The payroll for December 2026 is still being paid\. Wait until it is done, then try again\.$/);
    await h.switchTo(false); try { await kick(); assert.match((await h.refused(deactivate(c), 409, 'PAYROLL_PAYMENTS_UNFINISHED')).message, /^The payroll for December 2026 is on hold\. STECHAD has switched payroll off .* Contact STECHAD support\.$/); } finally { await h.switchTo(true); }
    // Adding money ends this one, so nobody is sent to STECHAD.
    c.wallet.balance = 0; await kick(); await says(/ is on hold\. The wallet is ₦[\d,.]+ short, .*send a little more\.$/);
    c.wallet.balance = 60000000; h.transfers.set(ada.account, ['PENDING']); await m.PayrollPayment.update({ next_check_at: new Date() }, { where: { organization_id: c.id } }); await kick();
    const record = [...h.records.values()].at(-1), { minor } = record; record.minor = 100; await m.PayrollPayment.update({ next_check_at: new Date() }, { where: { organization_id: c.id } }); await kick();
    await says(/ is on hold\. FairsurePay's record of a payment doesn't match ours\..* Contact STECHAD support\.$/);
    record.minor = minor; h.become(record, 'SUCCESS'); await h.finish(c); assert.equal((await h.slipOf(run, ada)).paid_at !== null, true);
  });

  test('no code to delete an organization is sent while it would be of no use', async () => {
    const c = await h.company({ staff: 0, balance: 0 }), ask = (confirmation = `delete ${c.organization.slug}`, as = c.owner) => h.call(`/organizations/${c.id}/deletion-code`, { as, body: { confirmation } }), sent = () => h.sent.filter((mail) => mail.to === c.owner.email && mail.replacements.code).length;
    c.wallet.balance = 20000; await h.refused(ask(), 409, 'ORGANIZATION_NOT_DEACTIVATED'); c.wallet.balance = 0; await h.ok(deactivate(c)); c.wallet.balance = 20000;
    await h.refused(ask('delete it'), 400, 'CONFIRMATION_MISMATCH'); await h.refused(ask(undefined, c.preparer), 403, 'MEMBERSHIP_UNAVAILABLE');
    assert.match((await h.refused(ask(), 409, 'PAYROLL_WALLET_NOT_EMPTY')).message, /Withdraw it/); c.wallet.down = true; await h.refused(ask(), 502, 'PAYROLL_PROVIDER_UNAVAILABLE'); c.wallet.down = false;
    const [payment] = await m.PayrollPayment.bulkCreate([{ organization_id: c.id, kind: 'withdrawal', reference: 'WDR-still-on-its-way', amount_minor: 1000, bank: { bank_code: '000013', account_number: c.account }, approved_at: new Date(), sent_at: new Date(), next_check_at: new Date(Date.now() + 3600000) }]);
    c.wallet.balance = 0; await h.refused(ask(), 409, 'PAYROLL_PAYMENTS_UNFINISHED'); await payment.update({ status: 'failed', settled_at: new Date(), failure_reason: 'No' });
    assert.equal(sent(), 0); assert.equal(await m.ConfirmationCode.count({ where: { organization_id: c.id } }), 0); await h.ok(ask()); assert.equal(sent(), 1);
  });

  test('an erased organization keeps its payments, and its wallet is closed as soon as Fairsure does it', async () => {
    const c = await h.company({ staff: 1, balance: h.NET + h.FEE }), run = await h.submitted(c); await h.approve(c, run); await h.finish(c);
    const { setWalletStatus } = require('../services/payroll/fairsure'), fairsure = require('../services/payroll/fairsure');
    fairsure.setWalletStatus = async () => { throw Object.assign(new Error('down'), { code: 'PAYROLL_PROVIDER_UNAVAILABLE' }); };
    try { assert.equal(await erase(c), 1); } finally { fairsure.setWalletStatus = setWalletStatus; }
    // Erased, whatever Fairsure did.
    assert.ok((await m.Organization.findByPk(c.id)).purged_at); assert.equal((await walletOf(c)).status, 'active');
    for (const model of ['PayrollRun', 'PayrollPayslip', 'PayrollPerson', 'PayrollBankAccount', 'PayrollApplication', 'PayrollOrganizationSettings']) assert.equal(await m[model].count({ where: { organization_id: c.id } }), 0, model);
    assert.equal(await m.PayrollPayment.count({ where: { organization_id: c.id } }), 1);
    await purge.runDue(); assert.deepEqual([c.wallet.status, (await walletOf(c)).status], ['TERMINATED', 'closed']);
    assert.equal(await m.IdentityAuditLog.count({ where: { action: 'organization.payroll_wallet_closed', target_id: c.id } }), 1);
    await purge.runDue(); assert.equal(await m.IdentityAuditLog.count({ where: { action: 'organization.payroll_wallet_closed', target_id: c.id } }), 1);
  });

  test('money that arrives after the deletion keeps the wallet open, and STECHAD hears about it once', async () => {
    const c = await h.company({ staff: 1, balance: 0 }), unknown = await h.company({ staff: 0, balance: 0 });
    await (await walletOf(unknown)).update({ status: 'creating' }); h.wallets.delete(unknown.ref);
    await h.ok(deactivate(c)); await h.ok(remove(c, await codeToDelete(c))); await expire(c); c.wallet.balance = 5000000;
    // Two processes at once.
    const closing = require('../services/payroll/closing'); await purge.runDue(); await m.PayrollWallet.update({ leftover_told_at: null }, { where: { organization_id: c.id } }); h.sent.length = 0; await Promise.all([closing.closeErased(), closing.closeErased()]);
    assert.ok((await m.Organization.findByPk(c.id)).purged_at); assert.deepEqual([c.wallet.status, (await walletOf(c)).status], ['ACTIVE', 'active']);
    const mails = () => h.sent.filter((mail) => mail.to === h.operator.email && /was erased/.test(mail.subject)).length;
    await eventually(async () => mails(), 1); await purge.runDue(); assert.equal(mails(), 1); assert.doesNotMatch(JSON.stringify(h.sent.filter((mail) => /erased/.test(mail.subject))), /50,?000/);
    c.wallet.balance = 0; await purge.runDue(); assert.deepEqual([c.wallet.status, (await walletOf(c)).status], ['TERMINATED', 'closed']);
    // A wallet Fairsure never opened is just closed here.
    await erase(unknown); assert.equal((await walletOf(unknown)).status, 'closed');
  });

  test('an erased account loses its tax ID, pension PIN and bank accounts, and the organization keeps its records', async () => {
    const c = await h.company({ staff: 2 }), [ada, ben] = c.staff; await h.payOf(c, ada, { tax_id: 'TAX-1' }); await h.payOf(c, ben, { tax_id: 'TAX-2' }); await h.account(c, ada);
    const run = await h.submitted(c); await h.approve(c, run); await h.finish(c);
    await ada.update({ is_active: false, deleted_at: new Date(), deleted_by_user_id: ada.user_id, purge_after: new Date(Date.now() - 1000) });
    assert.equal(await require('../services/accountPurge').runDue(), 1);
    const setup = async (user) => { const { tax_id, pension_pin } = await m.PayrollPerson.findOne({ where: { organization_id: c.id, user_id: user.user_id } }); return [tax_id, pension_pin, await m.PayrollBankAccount.count({ where: { user_id: user.user_id } })]; };
    assert.deepEqual([await setup(ada), await setup(ben)], [[null, null, 0], ['TAX-2', 'PEN1', 1]]);
    const slip = await h.slipOf(run, ada); assert.deepEqual([slip.person.tax_id, slip.bank.account_number, Boolean(slip.paid_at)], ['TAX-1', ada.account, true]);
    assert.equal(await m.PayrollPayment.count({ where: { user_id: ada.user_id } }), 1);
  });

  test('exports: last four digits for the organization, their own for a person, and never the wallet application', async () => {
    const c = await h.company({ staff: 2 }), other = await h.company({ staff: 1 }), [ada, ben] = c.staff, run = await h.submitted(c); await h.approve(c, run); await h.finish(c);
    await m.PayrollApplication.update({ director_bvn_last4: '4321', director_nin_last4: '8765' }, { where: { organization_id: c.id } });
    const exports = require('../services/dataExport'), db = exports.database(h.db), named = (data) => Object.fromEntries(data.areas.filter((area) => area.name.startsWith('payroll/')).map((area) => [area.name.slice(8), area.rows]));
    const all = await exports.collectOrganization(db, c.id), organization = named(all), text = JSON.stringify(all);
    assert.deepEqual(Object.keys(organization), ['settings', 'pay_details', 'bank_accounts', 'payrolls', 'payslips', 'payments']);
    assert.deepEqual([organization.payrolls.length, organization.payslips.length, organization.payments.length, organization.payslips[0].organization_id], [1, 2, 2, c.id]);
    for (const user of [ada, ben]) { assert.ok(!text.includes(user.account)); assert.ok([organization.bank_accounts.map((row) => row.account_number), organization.payslips.map((row) => row.bank.account_number), organization.payments.map((row) => row.bank.account_number)].every((list) => list.includes(`****${user.account.slice(-4)}`))); }
    assert.doesNotMatch(text, /4321"|8765|bvn|nin_/); assert.ok(!text.includes(c.account) && !text.includes(other.staff[0].account)); assert.ok(organization.payrolls[0].approved_at instanceof Date);
    // December is paid; January is only a draft, which Ada can't open either.
    await h.ok(c.at('/runs', c.preparer, { period: '2027-01' }));
    const mine = named(await exports.collectPersonal(db, ada.user_id));
    assert.deepEqual(mine.bank_accounts.map((row) => row.account_number), [ada.account]);
    assert.deepEqual(mine.payslips.map((row) => [row.period, row.person.name, Number(row.net_minor), row.bank.account_number]), [['2026-12', 'Ada Eze', h.NET, ada.account]]);
    assert.deepEqual(named(await exports.collectPersonal(db, c.owner.user_id)), { bank_accounts: [], payslips: [] });
  });
}

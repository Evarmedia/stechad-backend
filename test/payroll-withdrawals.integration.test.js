// Withdrawals (docs/payroll.md, slice 5): money going back to the company account STECHAD verified, through the worker
// that pays salaries. Each leaves once or not at all, only ever for that account, only with a second person, and
// whatever happens to the plan, HR or payroll there is a way to get the money out.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.BILLING_TEST_DATABASE_URL;
if (!url) test('payroll withdrawals HTTP/PostgreSQL integration (set BILLING_TEST_DATABASE_URL)', { skip: true }, () => {});
else {
  const { spawn } = require('node:child_process'), { once } = require('node:events');
  process.env.PLATFORM_MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  let h, m, payments, operator;
  before(async () => {
    h = await require('./support/payrollHarness').start(url, 'withdrawals'); ({ m } = h); payments = require('../services/payroll/payments');
    operator = await h.identity('Ope', 'Rator'); await m.PlatformRoleGrant.create({ user_id: operator.user_id, role_id: (await m.PlatformRole.findOne({ where: { role_key: 'platform_super_admin' } })).role_id });
  });
  after(() => h.stop());

  // Two doors to the same withdrawals.
  const hr = (c, as, path = '', body, method) => c.at(`/withdrawals${path}`, as, body, method);
  const own = (c, as, path = '', body, method) => h.call(`/organizations/${c.id}/payroll-wallet/withdrawals${path}`, { as, body, method });
  const platform = (path, body, method, as = operator) => h.call(`/platform/payroll${path}`, { as, body, method });
  // A second owner, who isn't in HR at all.
  async function partner(c) { const user = await h.identity('Pat', 'Ner'); await m.OrganizationMembership.create({ organization_id: c.id, user_id: user.user_id, membership_role: 'owner' }); return user; }
  async function codeFor(door, c, as, row) { await h.minuteLater(); await h.ok(door(c, as, `/${row.id}/approval-code`, { revision: row.revision })); return h.codeTo(as); }
  async function approve(door, c, as, row) { return h.ok(door(c, as, `/${row.id}/approve`, { revision: row.revision, code: await codeFor(door, c, as, row) })); }
  // Approved, and not sent here until the test says so.
  async function approved(c, amount_minor = 10000000) {
    const row = await h.ok(hr(c, c.preparer, '', { amount_minor })), { kick } = payments; payments.kick = async () => {};
    try { return await approve(hr, c, c.approver, row); } finally { payments.kick = kick; }
  }
  const latest = async (c) => (await h.ok(hr(c, c.preparer))).withdrawals[0];
  const paymentOf = async (row) => m.PayrollPayment.findByPk((await m.PayrollWithdrawal.findByPk(row.id)).payment_id);
  const pass = (died) => h.db.query(`UPDATE "${h.schema}".payroll_payments SET next_check_at = now() - interval '1 second'${died ? ", claimed_until = now() - interval '1 second'" : ''} WHERE status IN ('queued', 'sending', 'pending')`);
  const aDayOld = async (row, checks = 5) => (await paymentOf(row)).update({ approved_at: new Date(Date.now() - 86400000 - 1000), checks });
  const notices = async (c, kind) => (await m.Notification.findAll({ where: { organization_id: c.id } })).filter((row) => row.metadata.kind === `payroll.withdrawal_${kind}`).map((row) => row.user_id).sort();
  const ids = (...users) => users.map((user) => user.user_id).sort();
  const mailsTo = (user, subject) => h.sent.filter((mail) => mail.to === user.email && subject.test(mail.subject));
  async function eventually(check) { for (let i = 0; i < 100; i += 1) { if (check()) return; await new Promise((resolve) => { setTimeout(resolve, 20); }); } assert.ok(check()); }
  const worker = (die) => once(spawn(process.execPath, ['test/support/payrollWorker.js', url, h.schema, ...(die ? [die] : [])], { cwd: require('node:path').resolve(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'] }), 'exit');
  // It names the organization: the owner may have another one selected.
  const ownersPage = (c) => `/organization/settings?organization=${c.id}#payroll-wallet`;
  const NEVER = [0, 0], ACCOUNT = (c) => ({ bank_name: 'GTBank', account_number: c.account, account_name: 'KORA FOODS LTD' });

  test('one person asks, another approves with a code, and the money goes to the verified account once', async () => {
    const c = await h.company({ staff: 1, balance: 20000000 }), pat = await partner(c);
    const row = await h.ok(hr(c, c.preparer, '', { amount_minor: 10000000 })), { asked_at, ...rest } = row; assert.ok(asked_at);
    assert.deepEqual(rest, { id: row.id, status: 'waiting', amount_minor: 10000000, fee_minor: null, account: ACCOUNT(c), asked_by: { user_id: c.preparer.user_id, name: 'Bola Ade' }, approved_by: null, approved_at: null, settled_at: null, failure_reason: null, revision: 0 });
    // Everyone who may approve is told where they can open it: in the app in HR, by email when they aren't in HR.
    assert.deepEqual(await notices(c, 'requested'), ids(c.owner, c.approver));
    await eventually(() => mailsTo(pat, /Withdrawal to approve/).length === 1); assert.ok(mailsTo(pat, /./)[0].replacements.link.endsWith(ownersPage(c))); assert.equal(mailsTo(c.owner, /Withdrawal/).length, 0);

    const seen = await h.ok(hr(c, c.approver, `/${row.id}/approval`));
    assert.deepEqual(seen, { withdrawal: row, fees_minor: 5000, total_minor: 10005000, balance_minor: 20000000, shortfall_minor: 0, blockers: [], may_approve: true, why_not: null });
    const code = await codeFor(hr, c, c.approver, row);
    await h.refused(hr(c, c.approver, `/${row.id}/approve`, { revision: 0, code: code === '000000' ? '000001' : '000000' }), 400, 'CONFIRMATION_CODE_INVALID');
    await h.refused(hr(c, c.approver, `/${row.id}/approve`, { code }), 409, 'PAYROLL_CHANGED'); await h.refused(hr(c, c.approver, `/${row.id}/approval-code`, { revision: 0 }), 429, 'CONFIRMATION_CODE_RECENT');
    const sending = await h.ok(hr(c, c.approver, `/${row.id}/approve`, { revision: 0, code })); assert.equal(sending.status, 'sending'); assert.equal(sending.approved_by.name, 'Kemi Cole');
    await h.refused(hr(c, c.approver, `/${row.id}/approve`, { revision: sending.revision, code }), 409, 'PAYROLL_WRONG_STATUS');
    await h.finish(c);
    const paid = await latest(c); assert.deepEqual([paid.status, paid.fee_minor, paid.account, paid.failure_reason], ['succeeded', 5000, ACCOUNT(c), null]); assert.ok(paid.settled_at);
    assert.deepEqual([h.received(c.account), c.wallet.balance], [[1, 10000000], 9995000]);
    const post = h.posts.at(-1); assert.deepEqual([post.account, post.bank, post.wallet, post.narration], [c.account, '000013', c.ref, 'Payroll wallet withdrawal']); assert.match(post.reference, /^WDR-[0-9a-f]{32}$/);
    assert.deepEqual(await notices(c, 'succeeded'), ids(c.preparer, c.approver));
    assert.deepEqual((await m.AuditLog.findAll({ where: { organization_id: c.id, target_type: 'PayrollWithdrawal' }, order: [['occurred_at', 'ASC']] })).map((entry) => entry.action), ['payroll.withdrawal_requested', 'payroll.withdrawal_approval_code_sent', 'payroll.withdrawal_approved', 'payroll.withdrawal_succeeded']);
    // The owners' door shows the same wallet and the same withdrawals.
    const [mine, theirs] = [await h.ok(c.at('/wallet', c.preparer)), await h.ok(h.call(`/organizations/${c.id}/payroll-wallet`, { as: pat }))]; assert.deepEqual(theirs, mine); assert.deepEqual(mine.withdrawal_account, ACCOUNT(c));
    assert.deepEqual(await h.ok(own(c, pat)), await h.ok(hr(c, c.approver))); assert.equal((await h.ok(own(c, pat, '?page=2&size=1'))).withdrawals.length, 0);
  });

  test('how much: whole kobo up to ₦1,000,000, or everything the fee leaves, and never what is not there', async () => {
    // The most that fits, to the kobo, on both sides of every step of the fee table.
    const { most, withFees } = payments;
    for (const balance of [1100, 2000999, 2001000, 2002499, 2002501, 5002498, 5002500, 5004999, 5005001, 99999999]) { const amount = most(balance); assert.ok(withFees([amount]) <= balance, `${balance} fits`); assert.ok(withFees([amount + 1]) > balance, `${balance}: nothing more fits`); }
    const c = await h.company({ staff: 0, balance: 5000000 }), ask = (body) => hr(c, c.preparer, '', body);
    for (const body of [{}, { amount_minor: 99 }, { amount_minor: 100000001 }, { amount_minor: 1000.5 }, { amount_minor: '1000' }, { amount_minor: -5 }, { amount_minor: null }, { everything: true, amount_minor: 1000 }, { everything: 'yes' }]) await h.refused(ask(body), 400, 'PAYROLL_WITHDRAWAL_INVALID');
    const short = await h.refused(ask({ amount_minor: 4997501 }), 409, 'PAYROLL_WITHDRAWAL_BLOCKED'); assert.deepEqual(short.blockers.map((each) => [each.code, each.message, each.people]), [['wallet_short', short.message, []]]);
    const all = await h.ok(ask({ everything: true })); assert.equal(all.amount_minor, 4997500); await approve(hr, c, c.approver, all); await h.finish(c); assert.equal(c.wallet.balance, 0);
    c.wallet.balance = 1099; await h.refused(ask({ everything: true }), 400, 'PAYROLL_WITHDRAWAL_INVALID');
    c.wallet.balance = 300000000; const capped = await h.ok(ask({ everything: true })); assert.equal(capped.amount_minor, 100000000);
    // One at a time, also when two people ask at once. A cancelled one makes room.
    await h.refused(ask({ amount_minor: 1000 }), 409, 'PAYROLL_WITHDRAWAL_UNFINISHED');
    await h.refused(hr(c, c.approver, `/${capped.id}/cancel`, {}), 409, 'PAYROLL_CHANGED'); assert.equal((await h.ok(hr(c, c.approver, `/${capped.id}/cancel`, { revision: 0 }))).status, 'cancelled');
    await h.refused(hr(c, c.approver, `/${capped.id}/approval`), 409, 'PAYROLL_WRONG_STATUS');
    const two = await Promise.all([ask({ amount_minor: 1000 }), own(c, c.owner, '', { amount_minor: 2000 })]); assert.deepEqual(two.map((each) => each.code ?? each.status).sort(), [200, 'PAYROLL_WITHDRAWAL_UNFINISHED']);
    // What was there when it was asked for may be gone when it is approved: nothing is sent and the code stays good.
    const [{ data: row }] = two.filter((each) => each.status === 200), code = await codeFor(hr, c, c.approver, row), late = () => hr(c, c.approver, `/${row.id}/approve`, { revision: 0, code });
    for (const [change, blocker] of [[{ balance: 1000 }, 'wallet_short'], [{ balance: 300000000, down: true }, 'wallet_unreachable'], [{ down: false, status: 'SUSPENDED' }, 'wallet_restricted']]) { Object.assign(c.wallet, change); assert.equal((await h.refused(late(), 409, 'PAYROLL_WITHDRAWAL_BLOCKED')).blockers[0].code, blocker); }
    c.wallet.status = 'ACTIVE'; await m.PayrollWallet.update({ status: 'frozen' }, { where: { organization_id: c.id } }); assert.equal((await h.refused(late(), 409, 'PAYROLL_WITHDRAWAL_BLOCKED')).blockers[0].code, 'wallet_frozen');
    await m.PayrollWallet.update({ status: 'active' }, { where: { organization_id: c.id } });
    // A payment that settles after the balance was read makes that balance old: the check under lock says no.
    const codes = require('../services/confirmationCodes'), { consume } = codes;
    codes.consume = async (input) => { await consume(input); await m.PayrollPayment.update({ settled_at: new Date() }, { where: { organization_id: c.id, status: 'succeeded' } }); };
    try { assert.equal((await h.refused(late(), 409, 'PAYROLL_WITHDRAWAL_BLOCKED')).blockers[0].code, 'payments_unfinished'); } finally { codes.consume = consume; }
    await approve(hr, c, c.approver, row); await h.finish(c); assert.equal((await latest(c)).status, 'succeeded');
  });

  test('the second person: whoever asked needs somebody else, through either door, unless there is nobody', async () => {
    const c = await h.company({ staff: 1 }), { owner, preparer, approver, staff: [ada] } = c, row = await h.ok(hr(c, preparer, '', { amount_minor: 1000 }));
    // Who may do what in HR.
    for (const [as, path, body] of [[ada, '', undefined], [ada, '', { amount_minor: 1000 }], [approver, '', { amount_minor: 1000 }], [ada, `/${row.id}/approval`, undefined], [ada, `/${row.id}/cancel`, { revision: 0 }]]) await h.refused(hr(c, as, path, body), 403, 'PAYROLL_FORBIDDEN');
    for (const [path, body] of [['approval-code', { revision: 0 }], ['approve', { revision: 0, code: '123456' }]]) await h.refused(hr(c, preparer, `/${row.id}/${path}`, body), 403, 'PAYROLL_FORBIDDEN');
    assert.deepEqual((await h.ok(hr(c, preparer, `/${row.id}/approval`))).why_not, { code: 'PAYROLL_FORBIDDEN', message: 'You need permission to approve payroll. Kemi Cole or Olu Owner can approve it in Payroll.' }); await h.ok(hr(c, preparer, `/${row.id}/cancel`, { revision: 0 }));
    // An owner who asked needs the approver through their own door too, and is told who that is.
    const mine = await h.ok(hr(c, owner, '', { amount_minor: 1000 })), why = async (door) => { const seen = await h.ok(door(c, owner, `/${mine.id}/approval`)); assert.equal(seen.may_approve, !seen.why_not); return seen.why_not; }, OWN = 'You asked for this withdrawal, so someone else must approve it. ';
    const only = async (message) => { for (const door of [hr, own]) { assert.deepEqual(await why(door), { code: 'PAYROLL_OWN_WITHDRAWAL', message: OWN + message }); assert.equal((await h.refused(door(c, owner, `/${mine.id}/approval-code`, { revision: 0 }), 403, 'PAYROLL_OWN_WITHDRAWAL')).message, OWN + message); } };
    await only('Kemi Cole can approve it in Payroll.'); assert.deepEqual(await notices(c, 'requested'), ids(owner, approver, approver));
    // The approver can't sign in any more, then HR is closed to everyone: nobody is left, and the owner stands in.
    const access = require('../services/productAccess'), { requireHRAccess } = access, active = (is_active) => m.User.update({ is_active }, { where: { user_id: approver.user_id } });
    await active(false); for (const door of [hr, own]) assert.equal(await why(door), null); await active(true);
    const plan = (status) => m.BillingSubscription.update({ status }, { where: { organization_id: c.id } }), { status: paid } = await m.BillingSubscription.findOne({ where: { organization_id: c.id } }); await plan('suspended'); assert.equal(await why(own), null);
    const code = await codeFor(own, c, owner, mine); await plan(paid); await only('Kemi Cole can approve it in Payroll.');
    // HR is open again by the time of the approval: the code no longer helps. And not knowing is no reason to let them.
    await h.refused(own(c, owner, `/${mine.id}/approve`, { revision: 0, code }), 403, 'PAYROLL_OWN_WITHDRAWAL');
    access.requireHRAccess = async (input) => { if (input.userId === approver.user_id) throw new Error('billing is broken'); return requireHRAccess(input); };
    try { assert.equal((await own(c, owner, `/${mine.id}/approve`, { revision: 0, code })).status, 500); } finally { access.requireHRAccess = requireHRAccess; }
    // With a second owner there are two who can, each where they can. When the approver can't sign in, that owner is left.
    const pat = await partner(c); await only('Kemi Cole can approve it in Payroll. Pat Ner can approve it in Organization settings.');
    await active(false); await only('Pat Ner can approve it in Organization settings.');
    // A code is for the person it was sent to, and for one withdrawal.
    await h.refused(own(c, pat, `/${mine.id}/approve`, { revision: 0, code }), 400, 'CONFIRMATION_CODE_INVALID');
    const patsCode = await codeFor(own, c, pat, mine); // The owners' door says when to try again and what is in the way, like HR's.
    assert.ok((await h.refused(own(c, pat, `/${mine.id}/approval-code`, { revision: 0 }), 429, 'CONFIRMATION_CODE_RECENT')).retry_at);
    c.wallet.down = true; assert.equal((await h.refused(own(c, pat, `/${mine.id}/approve`, { revision: 0, code: patsCode }), 409, 'PAYROLL_WITHDRAWAL_BLOCKED')).blockers[0].code, 'wallet_unreachable'); c.wallet.down = false;
    await h.ok(own(c, pat, `/${mine.id}/cancel`, { revision: 0 }));
    const next = await h.ok(own(c, owner, '', { amount_minor: 1000 })); await h.refused(own(c, pat, `/${next.id}/approve`, { revision: 0, code: patsCode }), 400, 'CONFIRMATION_CODE_INVALID');
    assert.equal((await approve(own, c, pat, next)).approved_by.name, 'Pat Ner'); await h.finish(c); assert.deepEqual(h.received(c.account), [1, 1000]);
    // The second owner loses that role between the code and the approval: the check under lock says no.
    const last = await h.ok(own(c, owner, '', { amount_minor: 1000 })), lastCode = await codeFor(own, c, pat, last), codes = require('../services/confirmationCodes'), { consume } = codes;
    codes.consume = async (input) => { await consume(input); await m.OrganizationMembership.update({ membership_role: 'member' }, { where: { organization_id: c.id, user_id: pat.user_id } }); };
    try { await h.refused(own(c, pat, `/${last.id}/approve`, { revision: 0, code: lastCode }), 403, 'PAYROLL_FORBIDDEN'); } finally { codes.consume = consume; }
    await approve(own, c, owner, last); await h.finish(c); assert.equal(h.received(c.account)[0], 2); await active(true);
    assert.equal((await m.AuditLog.findAll({ where: { organization_id: c.id, action: 'payroll.withdrawal_approved' } })).filter((entry) => entry.changes.alone).length, 1);
  });

  test('only an owner stands in for a second person', async () => {
    const c = await h.company({ staff: 0 }), sam = await h.identity('Sam', 'Both'); await h.hire(c, sam, await h.custom(c, 'both', ['hr.staff', 'hr.payroll.prepare', 'hr.payroll.approve']));
    const row = await h.ok(hr(c, sam, '', { amount_minor: 1000 }));
    await m.User.update({ is_active: false }, { where: { user_id: [c.owner.user_id, c.approver.user_id] } });
    const message = 'You asked for this withdrawal, so someone else must approve it. Nobody else can right now, so contact STECHAD support.';
    assert.deepEqual((await h.ok(hr(c, sam, `/${row.id}/approval`))).why_not, { code: 'PAYROLL_OWN_WITHDRAWAL', message });
    await h.refused(hr(c, sam, `/${row.id}/approval-code`, { revision: 0 }), 403, 'PAYROLL_OWN_WITHDRAWAL');
  });

  test('whoever can approve is told where they can: an owner who only prepares in HR by email', async () => {
    const c = await h.company({ staff: 0 }), pat = await h.identity('Pat', 'Ner'); await h.hire(c, pat, await h.custom(c, 'officer2', ['hr.staff', 'hr.payroll.prepare']), 'owner');
    const row = await h.ok(hr(c, c.owner, '', { amount_minor: 1000 })); assert.deepEqual(await notices(c, 'requested'), ids(c.approver)); await eventually(() => mailsTo(pat, /Withdrawal to approve/).length === 1);
    await h.refused(hr(c, pat, `/${row.id}/approval-code`, { revision: 0 }), 403, 'PAYROLL_FORBIDDEN'); await approve(own, c, pat, row); await h.finish(c); assert.equal((await latest(c)).status, 'succeeded');
  });

  test('whatever breaks while people are told, a withdrawal that went out is recorded', async () => {
    const c = await h.company({ staff: 0 }), access = require('../services/productAccess'), { requireHRAccess } = access; await approved(c);
    // A failed query would undo everything in its transaction.
    access.requireHRAccess = async ({ transaction }) => { await h.db.query('SELECT broken', { transaction }); };
    try { await payments.kick(); } finally { access.requireHRAccess = requireHRAccess; }
    assert.deepEqual([(await latest(c)).status, h.received(c.account)[0], await notices(c, 'succeeded')], ['succeeded', 1, []]);
  });

  test("another organization's withdrawals and wallet are out of reach, through both doors and for STECHAD's guests", async () => {
    const [a, b] = [await h.company({ staff: 0 }), await h.company({ staff: 0 })], row = await h.ok(hr(a, a.preparer, '', { amount_minor: 1000 }));
    for (const [path, body] of [['approval', undefined], ['approval-code', { revision: 0 }], ['approve', { revision: 0, code: '123456' }], ['cancel', { revision: 0 }]]) {
      await h.refused(hr(b, b.approver, `/${row.id}/${path}`, body), 404, 'PAYROLL_WITHDRAWAL_NOT_FOUND'); await h.refused(own(b, b.owner, `/${row.id}/${path}`, body), 404, 'PAYROLL_WITHDRAWAL_NOT_FOUND');
      await h.refused(own(a, b.owner, `/${row.id}/${path}`, body), 403, 'MEMBERSHIP_UNAVAILABLE'); await h.refused(own(a, a.approver, `/${row.id}/${path}`, body), 403, 'ORGANIZATION_OWNER_REQUIRED');
    }
    await h.refused(own(b, b.owner, '/nonsense/approval'), 404, 'PAYROLL_WITHDRAWAL_NOT_FOUND');
    for (const path of ['', '/withdrawals']) { await h.refused(h.call(`/organizations/${a.id}/payroll-wallet${path}`, { as: b.owner }), 403, 'MEMBERSHIP_UNAVAILABLE'); await h.refused(h.call(`/organizations/${a.id}/payroll-wallet${path}`, { as: a.approver }), 403, 'ORGANIZATION_OWNER_REQUIRED'); }
    assert.equal((await h.ok(own(b, b.owner))).total, 0); assert.equal((await h.call(`/payroll/withdrawals`, { as: a.preparer, organization: b.organization })).status, 403);
    await m.PayrollWallet.destroy({ where: { organization_id: b.id } }); for (const door of [hr, own]) await h.refused(door(b, b.owner), 404, 'PAYROLL_WALLET_NOT_FOUND');
    assert.equal((await m.PayrollWithdrawal.findByPk(row.id)).status, 'waiting'); await h.ok(hr(a, a.preparer, `/${row.id}/cancel`, { revision: 0 }));
  });

  // What the next tries and lookups do, how the withdrawal ends, and why when it failed.
  const OUTCOMES = [
    [['SUCCESS'], [], 'succeeded'], [['PENDING then SUCCESS'], [], 'succeeded'], [['PENDING then FAILED'], [], 'failed', /could not make this payment/],
    [['FAILED'], [], 'failed', /could not make this payment/], [['drop'], [], 'succeeded'], [['silent'], [], 'succeeded'], [['500'], [], 'succeeded'], [['429'], [], 'succeeded'],
    [['SUCCESS then drop'], [], 'succeeded'], [['SUCCESS then silent'], [], 'succeeded'], [['SUCCESS then 500'], [], 'succeeded'], [['FAILED then drop'], [], 'failed', /could not make/],
    [['drop', '500', 'SUCCESS then silent'], [], 'succeeded'], [['SUCCESS then drop'], ['drop', '500'], 'succeeded'],
    // Fairsure says it doesn't have one that it has: the same reference is refused, so it can't go out twice.
    [['SUCCESS then drop'], ['none', 'none', 'none'], 'succeeded'],
    [['bad account'], [], 'failed', /refused the company account/], [['restricted'], [], 'failed', /stopped payments/], [['puzzling'], [], 'failed', /did not say clearly why/],
  ];
  test('whatever goes wrong on the way, the money leaves once or not at all and the withdrawal ends', async () => {
    const c = await h.company({ staff: 0 });
    for (const [how, looks, end, why] of OUTCOMES) {
      const label = JSON.stringify([how, looks]), before = h.received(c.account)[0], balance = c.wallet.balance; h.posts.length = 0;
      h.transfers.set(c.account, [...how]); h.lookups.set(c.account, [...looks]);
      await approved(c); await h.finish(c);
      const row = await latest(c); assert.deepEqual([row.status, h.received(c.account)[0] - before, balance - c.wallet.balance], end === 'succeeded' ? ['succeeded', 1, 10005000] : ['failed', 0, 0], label);
      if (why) assert.match(row.failure_reason, why, label);
      assert.equal(new Set(h.posts.map((post) => post.reference)).size, 1, `${label}: one reference`); assert.ok(h.posts.every((post) => post.account === c.account && post.wallet === c.ref), label);
    }
    // Only a refusal nobody understands is STECHAD's to look at.
    await eventually(() => mailsTo(operator, /needs you/).length === 1); assert.match(mailsTo(operator, /needs you/)[0].replacements.message, /do not recognise/);
  });

  test("a fee higher than Fairsure's table leaves it failed, not stuck, and less can be asked for at once", async () => {
    const c = await h.company({ staff: 0, balance: 10000000 }), { feeOf } = h.fairsure; h.fairsure.feeOf = () => 7500;
    try {
      const row = await h.ok(hr(c, c.preparer, '', { everything: true })); assert.equal(row.amount_minor, 9995000); await approve(hr, c, c.approver, row); await h.finish(c);
      const failed = await latest(c); assert.equal(failed.status, 'failed'); assert.match(failed.failure_reason, /didn't hold enough.*smaller amount/); assert.deepEqual([h.received(c.account), c.wallet.balance], [NEVER, 10000000]);
      assert.deepEqual(await notices(c, 'failed'), ids(c.preparer, c.approver));
      const less = await h.ok(hr(c, c.preparer, '', { amount_minor: 9992500 })); await approve(hr, c, c.approver, less); await h.finish(c);
      assert.deepEqual([(await latest(c)).status, (await latest(c)).fee_minor, c.wallet.balance], ['succeeded', 7500, 0]);
    } finally { h.fairsure.feeOf = feeOf; }
  });

  test('what changes on our side between approving and sending makes it fail before anything leaves', async () => {
    const c = await h.company({ staff: 0 }), wallet = (values) => m.PayrollWallet.update(values, { where: { organization_id: c.id } }), organization = (status) => m.Organization.update({ status }, { where: { organization_id: c.id } });
    for (const [spoil, mend, why] of [
      [() => wallet({ status: 'frozen' }), () => wallet({ status: 'active' }), /froze this wallet/],
      [() => { c.wallet.balance = 10004999; }, () => { c.wallet.balance = 1000000000; }, /didn't hold enough/],
      [() => { c.wallet.status = 'SUSPENDED'; }, () => { c.wallet.status = 'ACTIVE'; }, /stopped payments/],
      [() => organization('suspended'), () => organization('active'), /not active/],
      // Neither can happen through the app. The account is compared all the same.
      [() => m.PayrollApplication.update({ withdrawal_account_number: '8999999999' }, { where: { organization_id: c.id } }), () => m.PayrollApplication.update({ withdrawal_account_number: c.account }, { where: { organization_id: c.id } }), /company account changed/],
    ]) { await approved(c); await spoil(); await h.finish(c); await mend(); const row = await latest(c); assert.equal(row.status, 'failed', String(why)); assert.match(row.failure_reason, why); }
    // Fairsure unreachable is no reason: it waits.
    await approved(c); c.wallet.down = true; await payments.kick(); assert.equal((await latest(c)).status, 'sending'); c.wallet.down = false; await h.finish(c); assert.equal((await latest(c)).status, 'succeeded');
    assert.deepEqual([h.received(c.account)[0], h.received('8999999999')], [1, NEVER]);
  });

  test('one that may have gone out is never called failed on a refusal, only when Fairsure refuses the same reference a day later', async () => {
    const c = await h.company({ staff: 0, balance: 10005000 }), { feeOf } = h.fairsure;
    // The first try got no answer. The second is refused as short: the first may be what emptied the wallet.
    h.transfers.set(c.account, ['drop']); h.fairsure.feeOf = () => 7500; const row = await approved(c);
    for (let i = 0; i < 4; i += 1) { await pass(); await payments.kick(); }
    assert.equal((await latest(c)).status, 'sending'); assert.ok(h.posts.filter((post) => post.account === c.account).length > 1); assert.equal((await paymentOf(row)).status, 'queued');
    await h.refused(hr(c, c.preparer, '', { amount_minor: 1000 }), 409, 'PAYROLL_WITHDRAWAL_UNFINISHED');
    // A day on Fairsure still says the wallet is short, and it would have known the reference first: it has failed.
    await aDayOld(row); await pass(); await payments.kick(); assert.match((await latest(c)).failure_reason, /didn't hold enough/);
    // The same when our own check already finds the wallet short or stopped: Fairsure is asked all the same.
    for (const [spoil, mend, why] of [[() => { c.wallet.balance = 5000; }, () => { c.wallet.balance = 10005000; }, /didn't hold enough/], [() => { c.wallet.status = 'SUSPENDED'; }, () => { c.wallet.status = 'ACTIVE'; }, /stopped payments/]]) {
      h.transfers.set(c.account, ['drop']); const each = await approved(c); await payments.kick(); spoil(); await pass(); await payments.kick(); assert.equal((await latest(c)).status, 'sending', String(why));
      await aDayOld(each); await pass(); await payments.kick(); assert.match((await latest(c)).failure_reason, why); mend();
    }
    h.transfers.set(c.account, ['drop']); const second = await approved(c); await payments.kick(); await aDayOld(second); await pass(); await payments.kick(); await pass(); await payments.kick();
    assert.match((await latest(c)).failure_reason, /didn't hold enough/); h.fairsure.feeOf = feeOf;
    // Should Fairsure have it after all, its record counts.
    const payment = await paymentOf(second); h.records.set(payment.reference, { id: 'T-late', reference: payment.reference, wallet: c.ref, account: c.account, minor: 10000000, fee: 5000, status: 'SUCCESS', said: 'Approved' });
    await payment.update({ next_check_at: new Date() }); await payments.kick(); assert.deepEqual([(await latest(c)).status, (await latest(c)).failure_reason], ['succeeded', null]); assert.deepEqual(await notices(c, 'succeeded'), ids(c.preparer, c.approver));
  });

  // Fairsure sent it, its answer got lost, and it says it has no record. `known`: a second try was answered with 409.
  async function lost(c, body, known) {
    const row = await h.ok(hr(c, c.preparer, '', body)); h.transfers.set(c.account, ['SUCCESS then drop']); h.lookups.set(c.account, Array(200).fill('none')); await approve(hr, c, c.approver, row); await payments.kick();
    if (known) { for (let i = 0; i < 2; i += 1) { await pass(); await payments.kick(); } assert.equal((await paymentOf(row)).problem, 'record_mismatch'); }
    await aDayOld(row); return row;
  }
  // Rounds later it still isn't called failed, so nobody can ask for the same money again.
  async function stays(c, row, label) { for (let i = 0; i < 3; i += 1) { await pass(); await payments.kick(); } assert.ok(payments.UNFINISHED.includes((await paymentOf(row)).status), label); assert.equal(h.received(c.account)[0], 1, label); }
  async function foundAtLast(c, row) { h.lookups.delete(c.account); await pass(); await payments.kick(); assert.deepEqual([(await latest(c)).status, h.received(c.account)[0]], ['succeeded', 1]); assert.equal((await paymentOf(row)).problem, null); }

  test('that Fairsure knows a withdrawal is remembered, also when the next lookup gets no answer', async () => {
    const c = await h.company({ staff: 0 }), row = await h.ok(hr(c, c.preparer, '', { amount_minor: 10000000 })), told = () => mailsTo(operator, new RegExp(`^${c.organization.name}'s payroll needs you`)).length;
    h.transfers.set(c.account, ['SUCCESS then drop']); h.lookups.set(c.account, ['none', 'none', 'none', 'drop', ...Array(200).fill('none')]); await approve(hr, c, c.approver, row); await payments.kick();
    for (let i = 0; i < 2; i += 1) { await pass(); await payments.kick(); } assert.equal((await paymentOf(row)).problem, 'record_mismatch'); await eventually(() => told() === 1);
    // Then Fairsure forgets it and refuses for another reason, for a day.
    const { reference } = await paymentOf(row), record = h.records.get(reference); h.records.delete(reference); c.wallet.status = 'SUSPENDED'; await aDayOld(row);
    for (let i = 0; i < 3; i += 1) { await pass(); await payments.kick(); } assert.equal((await latest(c)).status, 'sending'); c.wallet.status = 'ACTIVE';
    // Its record is back but never gets on: STECHAD hears that too, and people don't hear twice.
    h.records.set(reference, { ...record, status: 'PENDING' }); h.lookups.delete(c.account); for (let i = 0; i < 2; i += 1) { await pass(); await payments.kick(); }
    assert.deepEqual([(await latest(c)).status, (await paymentOf(row)).problem], ['sending', null]); await eventually(() => told() === 2); assert.deepEqual(await notices(c, 'unconfirmed'), ids(c.preparer, c.approver));
    record.status = 'SUCCESS'; h.records.set(reference, record); await foundAtLast(c, row);
  });

  test("one that went out is never called failed because Fairsure can't find it, whatever happens to the wallet or the organization", async () => {
    const organization = (c, status) => m.Organization.update({ status }, { where: { organization_id: c.id } }), wallet = (c, status) => m.PayrollWallet.update({ status }, { where: { organization_id: c.id } });
    const STATES = { frozen: [(c) => wallet(c, 'frozen'), (c) => wallet(c, 'active')], suspended: [(c) => organization(c, 'suspended'), (c) => organization(c, 'active')], deactivated: [(c) => organization(c, 'deactivated'), (c) => organization(c, 'active')], stopped: [(c) => { c.wallet.status = 'SUSPENDED'; }, (c) => { c.wallet.status = 'ACTIVE'; }], short: [(c) => { c.wallet.balance = 0; }, () => {}] };
    for (const known of [true, false]) for (const [name, [spoil, mend]] of Object.entries(STATES)) {
      const label = `${name}, ${known ? 'known by its reference' : 'never answered'}`, c = await h.company({ staff: 0 }), told = () => mailsTo(operator, new RegExp(`^${c.organization.name}'s payroll needs you`)).length;
      const row = await lost(c, { amount_minor: 10000000 }, known); await spoil(c); await stays(c, row, label); await mend(c);
      assert.equal((await latest(c)).status, 'sending', label); await h.refused(hr(c, c.preparer, '', { amount_minor: 1000 }), 409, 'PAYROLL_WITHDRAWAL_UNFINISHED');
      // Whoever can't open HR just then isn't sent there. STECHAD always hears it, and hears it when Fairsure turns out to know the reference.
      assert.deepEqual(await notices(c, 'unconfirmed'), !known && ['suspended', 'deactivated'].includes(name) ? [] : ids(c.preparer, c.approver), label); await eventually(() => told() === (known || ['frozen', 'suspended'].includes(name) ? 1 : 2));
      await foundAtLast(c, row);
    }
  });

  test('"everything" that went out leaves the wallet short, which is no reason to call it failed', async () => {
    const c = await h.company({ staff: 0, balance: 5000000 }); h.posts.length = 0; const row = await lost(c, { everything: true }); assert.equal(c.wallet.balance, 0);
    await stays(c, row); assert.ok(h.posts.length > 1 && h.posts.slice(1).every((post) => post.repeated)); assert.equal((await latest(c)).status, 'sending');
    // Waiting doesn't help whoever wants to close the organization.
    assert.match((await h.refused(h.call(`/organizations/${c.id}/deactivate`, { as: c.owner, body: { confirmation: `deactivate ${c.organization.slug}` } }), 409, 'PAYROLL_PAYMENTS_UNFINISHED')).message, /hasn't confirmed a withdrawal.*Contact STECHAD support/); await foundAtLast(c, row);
  });

  test("a refusal proves nothing once Fairsure said it knows the reference, nor in words we don't know", async () => {
    const c = await h.company({ staff: 0 }), row = await lost(c, { amount_minor: 10000000 }, true), { reference } = await paymentOf(row), record = h.records.get(reference);
    // It forgets the payment altogether, and refuses the reference.
    h.records.delete(reference); c.wallet.status = 'SUSPENDED'; for (let i = 0; i < 3; i += 1) { await pass(); await payments.kick(); } assert.equal((await latest(c)).status, 'sending');
    c.wallet.status = 'ACTIVE'; h.records.set(reference, record); await foundAtLast(c, row);
    for (const words of ['puzzling', 'bad account']) {
      h.transfers.set(c.account, ['drop', ...Array(4).fill(words)]); const next = await approved(c); await payments.kick(); await aDayOld(next); for (let i = 0; i < 4; i += 1) { await pass(); await payments.kick(); }
      assert.equal((await latest(c)).status, 'sending', words); await h.finish(c); assert.equal((await latest(c)).status, 'succeeded');
    }
  });

  test('one that could only be sent after waiting a day is not given up, or called late, a minute later', async () => {
    const c = await h.company({ staff: 0, balance: 10005000 }), { feeOf } = h.fairsure, row = await approved(c);
    c.wallet.down = true; await payments.kick(); await aDayOld(row, 0); c.wallet.down = false; h.transfers.set(c.account, ['drop']); h.fairsure.feeOf = () => 7500;
    try {
      // Sent for the first time only now, without an answer; then refused.
      await pass(); await payments.kick(); await pass(); await payments.kick(); await pass(); await payments.kick();
      assert.equal((await latest(c)).status, 'sending'); assert.deepEqual(await notices(c, 'unconfirmed'), []);
      for (let i = 0; i < 6; i += 1) { await pass(); await payments.kick(); } assert.equal((await latest(c)).status, 'failed'); assert.deepEqual(h.received(c.account), NEVER);
    } finally { h.fairsure.feeOf = feeOf; }
    // One that was never sent at all is heard of after the day.
    const heard = (await notices(c, 'unconfirmed')).length, waiting = await approved(c); c.wallet.down = true; await aDayOld(waiting, 0); await payments.kick(); assert.equal((await latest(c)).status, 'sending'); assert.equal((await notices(c, 'unconfirmed')).length, heard + 2); c.wallet.down = false;
    await h.finish(c); assert.deepEqual([(await latest(c)).status, h.received(c.account)[0]], ['succeeded', 1]);
  });

  test('still unfinished after a day, or a record that is not ours: the people hear it once, and STECHAD once for each reason', async () => {
    const c = await h.company({ staff: 0 }), told = () => mailsTo(operator, new RegExp(`^${c.organization.name}'s payroll needs you`)).map((mail) => mail.replacements.message);
    h.transfers.set(c.account, ['PENDING']); const row = await approved(c); await payments.kick(); assert.deepEqual(await notices(c, 'unconfirmed'), []);
    await aDayOld(row); for (let i = 0; i < 3; i += 1) { await pass(); await payments.kick(); }
    assert.equal((await latest(c)).status, 'sending'); assert.deepEqual(await notices(c, 'unconfirmed'), ids(c.preparer, c.approver)); await eventually(() => told().length === 1); assert.match(told()[0], /a day after approval/);
    // Fairsure now names another wallet, then another amount: never a success.
    const record = h.records.get((await paymentOf(row)).reference), { minor } = record; h.become(record, 'SUCCESS'); record.minor = 100; for (let i = 0; i < 3; i += 1) { await pass(); await payments.kick(); }
    assert.equal((await latest(c)).status, 'sending'); await eventually(() => told().length === 2); assert.match(told()[1], /match ours, or is gone/); assert.equal((await paymentOf(row)).problem, 'record_mismatch');
    record.minor = minor; await pass(); await payments.kick(); assert.equal((await latest(c)).status, 'succeeded'); assert.equal((await notices(c, 'unconfirmed')).length, 2);
  });

  test('a process killed before, during or after the transfer: the next one finishes it without sending twice', async () => {
    for (const die of ['before', 'during', 'after']) {
      const c = await h.company({ staff: 0 }); if (die === 'during') h.transfers.set(c.account, ['SUCCESS then silent']);
      const row = await approved(c), [, signal] = await worker(die); assert.equal(signal, 'SIGKILL', die); assert.equal((await paymentOf(row)).status, 'sending', die);
      await payments.kick(); assert.equal((await paymentOf(row)).status, 'sending', `${die}: nobody touches it while the claim lasts`);
      h.posts.length = 0; for (let i = 0; i < 3; i += 1) { await pass(true); await payments.kick(); }
      assert.equal((await latest(c)).status, 'succeeded', die); assert.deepEqual([h.received(c.account), c.wallet.balance], [[1, 10000000], 989995000], die); assert.ok(h.posts.every((post) => !post.repeated), die);
    }
  });

  test('five processes at once, a worker that slept, and two approvals at once each send it once', async () => {
    const c = await h.company({ staff: 0 }); h.transfers.set(c.account, ['drop', 'SUCCESS then silent']); h.posts.length = 0;
    await approved(c); for (let i = 0; i < 4; i += 1) { await Promise.all([worker(), worker(), worker(), worker(), payments.kick()]); await pass(); }
    assert.equal((await latest(c)).status, 'succeeded'); assert.deepEqual(h.received(c.account), [1, 10000000]); assert.ok(h.posts.every((post) => !post.repeated));
    // Another worker has taken it over while this one waits for its answer: that answer changes nothing.
    const adapter = require('../services/payroll/fairsure'), { payout } = adapter, row = await approved(c), taken = new Date(Date.now() + 600000);
    adapter.payout = async (order) => { const answer = await payout(order); await m.PayrollPayment.update({ claimed_until: taken }, { where: { reference: order.reference } }); return answer; };
    try { await payments.kick(); } finally { adapter.payout = payout; }
    assert.deepEqual([(await paymentOf(row)).status, (await paymentOf(row)).provider_transaction_id], ['sending', null]); await pass(true); await payments.kick(); assert.equal((await latest(c)).status, 'succeeded'); assert.equal(h.received(c.account)[0], 2);
    // Two people approve the same one at the same moment.
    const both = await h.ok(hr(c, c.preparer, '', { amount_minor: 1000 })), codes = [await codeFor(hr, c, c.approver, both), await codeFor(own, c, c.owner, both)];
    const answers = await Promise.all([hr(c, c.approver, `/${both.id}/approve`, { revision: 0, code: codes[0] }), own(c, c.owner, `/${both.id}/approve`, { revision: 0, code: codes[1] })]);
    assert.deepEqual(answers.map((each) => each.status).sort(), [200, 409]); await h.finish(c); assert.equal(h.received(c.account)[0], 3); assert.equal(await m.PayrollPayment.count({ where: { organization_id: c.id } }), 3);
  });

  test('a payroll and a withdrawal never spend the same money', async () => {
    const c = await h.company({ staff: 1, balance: h.NET + h.FEE }), [ada] = c.staff, run = await h.submitted(c), row = await h.ok(hr(c, c.preparer, '', { everything: true }));
    await h.minuteLater(); await h.ok(c.at(`/runs/${run.id}/approval-code`, c.approver, { revision: run.revision })); const runCode = h.codeTo(c.approver), code = await codeFor(own, c, c.owner, row);
    // Slow enough that whichever comes second finds the first on its way.
    h.transfers.set(ada.account, ['PENDING']); h.transfers.set(c.account, ['PENDING']);
    const answers = await Promise.all([c.at(`/runs/${run.id}/approve`, c.approver, { revision: run.revision, code: runCode }), own(c, c.owner, `/${row.id}/approve`, { revision: 0, code })]);
    assert.deepEqual(answers.map((each) => each.status).sort(), [200, 409]); const [won, lost] = answers[0].status === 200 ? answers : [...answers].reverse(); assert.ok(won.data); assert.equal(lost.blockers[0].code, 'payments_unfinished');
    await payments.kick(); assert.equal(h.received(ada.account)[0] + h.received(c.account)[0], 1); assert.ok(c.wallet.balance >= 0);
    // While a withdrawal is on its way a payroll waits, and the other way round.
    const [mine] = answers[1].status === 200 ? [c.at(`/runs/${run.id}/approval`, c.approver)] : [hr(c, c.approver, `/${row.id}/approval`)]; assert.ok((await h.ok(mine)).blockers.some((each) => each.code === 'payments_unfinished'));
    for (const record of h.records.values()) if (record.status === 'PENDING') h.become(record, 'SUCCESS'); await h.finish(c);
  });

  test('money can always get out: payroll off, the plan lapsed, nobody in HR, the organization deactivated', async () => {
    const c = await h.company({ staff: 0 }), out = async (door, asker, approver, theirs = door) => { const row = await h.ok(door(c, asker, '', { amount_minor: 1000 })); await approve(theirs, c, approver, row); await h.finish(c); assert.equal((await latest2()).status, 'succeeded'); }, latest2 = async () => (await h.ok(own(c, c.owner))).withdrawals[0];
    await h.switchTo(false); try { await out(hr, c.preparer, c.approver); await out(own, c.owner, c.approver, hr); } finally { await h.switchTo(true); }
    // The plan ends: HR is closed to everyone, and the owner is told by email where to look instead.
    await m.BillingSubscription.update({ status: 'suspended' }, { where: { organization_id: c.id } }); const told = await notices(c, 'succeeded');
    assert.equal((await hr(c, c.preparer)).status, 403); await out(own, c.owner, c.owner); await eventually(() => mailsTo(c.owner, /Withdrawal paid/).length === 1); assert.deepEqual(await notices(c, 'succeeded'), told);
    assert.equal(mailsTo(c.preparer, /Withdrawal/).length, 0, 'someone who can open it nowhere is not sent there');
    // Money that arrives after the organization was deactivated.
    c.wallet.balance = 0; await h.ok(h.call(`/organizations/${c.id}/deactivate`, { as: c.owner, body: { confirmation: `deactivate ${c.organization.slug}` } })); c.wallet.balance = 5000000;
    const all = await h.ok(own(c, c.owner, '', { everything: true })); await approve(own, c, c.owner, all); await h.finish(c); assert.deepEqual([(await latest2()).status, c.wallet.balance, h.received(c.account)[0]], ['succeeded', 0, 4]);
    assert.equal((await h.ok(h.call(`/organizations/${c.id}/payroll-wallet`, { as: c.owner }))).balance_minor, 0); await h.refused(own(c, c.approver), 403, 'MEMBERSHIP_UNAVAILABLE');
    // Suspended by STECHAD: the owner is told so, and nobody else learns it.
    await m.Organization.update({ status: 'suspended' }, { where: { organization_id: c.id } }); await h.refused(own(c, c.owner), 409, 'ORGANIZATION_SUSPENDED'); await h.refused(own(c, c.owner, '', { amount_minor: 1000 }), 409, 'ORGANIZATION_SUSPENDED'); await h.refused(own(c, c.approver), 403, 'MEMBERSHIP_UNAVAILABLE');
  });

  test('a withdrawal the bank returns has failed, counts for no payroll fee, and can be asked for again', async () => {
    const c = await h.company({ staff: 1, on: await h.plan({ price: 50000 }) }), fees = require('../services/payroll/fees'), units = () => m.BillingUsageEvent.sum('quantity', { where: { organization_id: c.id, feature_key: 'hr.payroll' } });
    const run = await h.submitted(c); await h.approve(c, run); await h.finish(c); await fees.run(); assert.equal(await units(), 1);
    const row = await approved(c); await h.finish(c); await fees.run(); assert.equal(await units(), 1, 'a withdrawal is not a person paid');
    const payment = await paymentOf(row), balance = c.wallet.balance; h.become(h.records.get(payment.reference), 'REVERSED');
    // Fairsure's webhook only says where to look; the record decides, as for salaries.
    const raw = Buffer.from(JSON.stringify({ event: 'payout.reversed', data: { merchantReference: payment.reference } })); await payments.webhook(raw, { 'x-paysure-signature': require('node:crypto').createHmac('sha512', process.env.FAIRSURE_PRIVATE_KEY).update(raw).digest('hex') });
    await payments.kick(); await fees.run();
    const back = await latest(c); assert.equal(back.status, 'failed'); assert.match(back.failure_reason, /^The bank returned this payment/); assert.deepEqual([h.received(c.account), c.wallet.balance], [NEVER, balance + 10005000]);
    assert.equal(await units(), 1, 'nor is its return a person given back'); assert.equal(await m.BillingUsageEvent.count({ where: { organization_id: c.id, feature_key: 'hr.payroll' } }), 1);
    assert.deepEqual(await notices(c, 'returned'), ids(c.preparer, c.approver)); assert.ok((await h.slipOf(run, c.staff[0])).paid_at);
    await approved(c); await h.finish(c); assert.equal((await latest(c)).status, 'succeeded'); assert.equal((await h.ok(hr(c, c.preparer))).total, 2);
  });

  test('only STECHAD changes the company account, with a reason, and never under a withdrawal', async () => {
    const c = await h.company({ staff: 0 }), change = (body, as) => platform(`/wallets/${c.id}/withdrawal-account`, body, 'PUT', as), account = { bank_code: '000014', account_number: '7000000001', reason: 'They moved to Access Bank, seen on their letter' };
    await h.refused(change(account, c.owner), 403, 'PLATFORM_ACCESS_DENIED'); for (const [path, body] of [['/banks'], ['/bank-lookup', account]]) await h.refused(platform(path, body, undefined, c.owner), 403, 'PLATFORM_ACCESS_DENIED');
    await h.refused(change(account), 403, 'MFA_SETUP_REQUIRED');
    const { secret } = await h.ok(h.call('/platform/mfa/enroll', { method: 'POST', body: {}, as: operator })); await h.ok(h.call('/platform/mfa/confirm', { body: { code: require('./support/platformAuthenticator')(secret) }, as: operator }));
    assert.deepEqual(await h.ok(platform('/banks')), [{ code: '000014', name: 'Access Bank' }, { code: '000013', name: 'GTBank' }]);
    // Limited and trading differ only in how they are written; another name is pointed out.
    assert.deepEqual(await h.ok(platform('/bank-lookup', { ...account, organization_id: c.id })), { account_name: 'KORA FOODS LIMITED', name_differs: false }); assert.deepEqual(await h.ok(platform('/bank-lookup', account)), { account_name: 'KORA FOODS LIMITED' });
    h.fairsure.name = 'SOMEONE ELSE'; try { assert.equal((await h.ok(platform('/bank-lookup', { ...account, organization_id: c.id }))).name_differs, true); } finally { h.fairsure.name = 'KORA FOODS LIMITED'; }
    await h.refused(change({ ...account, reason: ' ' }), 400, 'AUDIT_REASON_REQUIRED'); await h.refused(change({ ...account, account_number: '123' }), 400, 'PAYROLL_ACCOUNT_INVALID'); await h.refused(platform(`/wallets/${require('node:crypto').randomUUID()}/withdrawal-account`, account, 'PUT'), 404, 'PAYROLL_WALLET_NOT_FOUND');
    // While one waits, and while one is being sent.
    const row = await h.ok(hr(c, c.preparer, '', { amount_minor: 1000 })); await h.refused(change(account), 409, 'PAYROLL_WITHDRAWAL_UNFINISHED'); await h.ok(hr(c, c.preparer, `/${row.id}/cancel`, { revision: 0 }));
    h.transfers.set(c.account, ['PENDING']); const sent = await approved(c); await payments.kick(); require('../middleware/accountLookupLimit').resetKey(operator.user_id);
    await h.refused(change(account), 409, 'PAYROLL_WITHDRAWAL_UNFINISHED'); h.become(h.records.get((await paymentOf(sent)).reference), 'SUCCESS'); await h.finish(c);
    const changed = await h.ok(change(account)); assert.deepEqual([changed.legal_name, changed.withdrawal_account], ['Kora Foods Ltd', { bank_name: 'Access Bank', account_number: '7000000001', account_name: 'KORA FOODS LIMITED', name_differs: false }]);
    assert.deepEqual((await h.ok(platform('/wallets?size=100'))).wallets.find((each) => each.organization.organization_id === c.id).withdrawal_account, changed.withdrawal_account);
    await eventually(() => mailsTo(c.owner, /withdrawal account was changed/).length === 1); assert.ok(mailsTo(c.owner, /withdrawal account/)[0].replacements.link.endsWith(ownersPage(c)));
    assert.equal((await m.Notification.findOne({ where: { organization_id: c.id, title: 'Withdrawal account changed' } })).action_url, ownersPage(c));
    const [entry] = await m.IdentityAuditLog.findAll({ where: { action: 'platform.payroll.withdrawal_account_changed', target_id: c.id } }); assert.match(entry.changes.reason, /Access Bank/); assert.equal(await m.AuditLog.count({ where: { organization_id: c.id, action: 'payroll.withdrawal_account_changed' } }), 1);
    // The earlier one keeps saying where it went; the next goes to the new account.
    assert.equal((await latest(c)).account.account_number, c.account); await approved(c); await h.finish(c); assert.deepEqual([h.received('7000000001'), h.received(c.account)[0]], [[1, 10000000], 1]); assert.equal(h.posts.at(-1).bank, '000014');
    require('../middleware/accountLookupLimit').resetKey(operator.user_id); let last; for (let i = 0; i < 11; i += 1) last = await platform('/bank-lookup', account); assert.deepEqual([last.status, last.code], [429, 'PAYROLL_LOOKUP_LIMITED']);
  });

  test('an erased organization loses its withdrawals and keeps their payments, which are never sent or looked up', async () => {
    const c = await h.company({ staff: 0, balance: 10005000 }), row = await approved(c), payment = await paymentOf(row); await h.finish(c);
    const next = await m.PayrollPayment.create({ organization_id: c.id, kind: 'withdrawal', reference: 'WDR-orphan-of-an-erased-one', amount_minor: 1000, bank: payment.bank, approved_at: new Date(), sent_at: new Date(), next_check_at: new Date(0) });
    c.wallet.balance = 5000000; h.posts.length = 0;
    await m.Organization.update({ status: 'archived', purge_after: new Date(Date.now() - 1000) }, { where: { organization_id: c.id } }); assert.equal(await require('../services/organizationPurge').runDue(), 1);
    assert.deepEqual([await m.PayrollWithdrawal.count({ where: { organization_id: c.id } }), await m.PayrollPayment.count({ where: { organization_id: c.id } })], [0, 2]);
    await payments.kick(); await next.reload(); assert.deepEqual([next.status, next.checks, next.claimed_until, h.posts.length], ['queued', 0, null, 0]);
  });

  test('no amount or account number reaches notices, emails, audits or codes, and the database keeps the rules', async () => {
    const c = await h.company({ staff: 0 }), row = await approved(c, 12345600); await h.finish(c);
    const everything = JSON.stringify([h.sent, await m.Notification.findAll(), await m.AuditLog.findAll({ where: { target_type: 'PayrollWithdrawal' } }), await m.IdentityAuditLog.findAll()]);
    for (const secret of ['12345600', '123,456', '123456.00', c.account, '7000000001', '10000000"']) assert.equal(everything.includes(secret), false, secret);
    const sql = (text) => h.db.query(text.replaceAll('$T', `"${h.schema}".payroll_withdrawals`).replaceAll('$O', `'${c.id}'`).replaceAll('$U', `'${c.preparer.user_id}'`)), insert = (columns, values) => sql(`INSERT INTO $T (withdrawal_id, organization_id, asked_by_user_id, asked_at, ${columns}) VALUES (gen_random_uuid(), $O, $U, now(), ${values})`);
    await insert('amount_minor', '100'); for (const [columns, values] of [['amount_minor', '100'], ['amount_minor, status', "99, 'cancelled'"], ['amount_minor, status', "100000001, 'cancelled'"], ['amount_minor, status', "100, 'approved'"]]) await assert.rejects(insert(columns, values), columns);
    await assert.rejects((await paymentOf(row)).update({ bank: { bank_code: '000014', account_number: '7000000001' } }), /keeps its amount, account and reference/);
    await assert.rejects(require('../migrations/20261226150000-payroll-withdrawals').down(h.db.getQueryInterface()), /can't be reverted/);
  });
}

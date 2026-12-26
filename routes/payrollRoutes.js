// /api/payroll (docs/payroll.md, "API"): HR's payroll pages for people with a payroll permission, and each
// person's own bank account and payslips. Signed in as an HR member of the selected organization.
const router = require('express').Router();
const { rateLimit } = require('express-rate-limit');
const { authenticate } = require('../middleware/auth');
const { fail } = require('../services/billing/domain');
const access = require('../services/payroll/access');
const settings = require('../services/payroll/settings');
const people = require('../services/payroll/people');
const bankAccounts = require('../services/payroll/bankAccounts');
const runs = require('../services/payroll/runs');
const approval = require('../services/payroll/approval');
const reports = require('../services/payroll/reports');

router.use(authenticate);
// `allow` decides who may call; the handler gets the person, their organization and, on HR's pages, their payroll rights.
const handle = (allow, action, reply = (res, data) => res.json({ success: true, data })) => async (req, res) => {
  try {
    if (!req.tenant) throw fail(409, 'ORGANIZATION_REQUIRED', 'Select an organization first');
    const rights = await allow(req);
    const data = await action(req, req.tenant.organizationId, rights);
    reply(res.set('Cache-Control', 'no-store'), data);
  } catch (error) {
    // The name and message only: a database error also carries the values it was given.
    if (!error.status) console.error('Payroll request failed:', req.method, req.route?.path, error.name, error.message);
    res.status(error.status || 500).json({ success: false, code: error.code || 'PAYROLL_REQUEST_FAILED', message: error.status ? error.message : 'Payroll request failed. Try again.', ...Object.fromEntries(['problems', 'blockers', 'retry_at'].filter((key) => error[key]).map((key) => [key, error[key]])) });
  }
};
const sendPdf = (res, { file, filename }) => res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename}"` }).send(file);
const sendXlsx = (res, { file, filename }) => res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${filename}"` }).send(file);
const anyone = () => {};
const hr = (req) => access.requirePayroll(req);
const preparer = (req) => access.requirePayroll(req, { prepare: true });
const payee = (req) => access.requirePayee(req);
const payeeWhenOn = (req) => access.requirePayee(req, { on: true });
// Looking up names is guessable, so each person gets 10 a minute across both routes that do it.
const lookupLimit = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, keyGenerator: (req) => req.user.user_id, handler: (req, res) => res.status(429).json({ success: false, code: 'PAYROLL_LOOKUP_LIMITED', message: 'Too many account checks. Try again in a minute.' }) });

/**
 * @swagger
 * /payroll/status:
 *   get:
 *     summary: Whether payroll is on and in the plan, and what this person may do
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/settings:
 *   get:
 *     summary: The organization's gross pay split, pension switch and payday
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     summary: Change the pay settings (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/people:
 *   get:
 *     summary: Everyone the organization can pay, with their pay details and bank account status
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/people/{userId}:
 *   put:
 *     summary: Save one person's pay details (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/banks:
 *   get:
 *     summary: Banks people can be paid into
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/bank-lookup:
 *   post:
 *     summary: The name a bank holds for an account number
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/me/bank-account:
 *   get:
 *     summary: The signed-in person's own bank account and any waiting change
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     summary: Add or ask to change the signed-in person's bank account
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/bank-changes:
 *   get:
 *     summary: Bank changes waiting for a decision
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/bank-changes/{id}:
 *   post:
 *     summary: Approve or reject a bank change
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs:
 *   get:
 *     summary: The organization's payrolls, latest month first
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     summary: Start a month's payroll as a draft (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}:
 *   get:
 *     summary: One payroll with its payslips and what stops it being submitted
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/payslips/{payslipId}:
 *   put:
 *     summary: Change one-off items, days to pay or paid outside on a draft payslip (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/refresh:
 *   post:
 *     summary: Read salaries, people and bank details into a draft again (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/submit:
 *   post:
 *     summary: Freeze a draft and send it for approval (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/return:
 *   post:
 *     summary: Send a submitted payroll back to draft (approvers, or its preparer)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/cancel:
 *   post:
 *     summary: Cancel a draft or submitted payroll (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/approval:
 *   get:
 *     summary: What approving would send, with the wallet's balance now and everything in the way
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/approval-code:
 *   post:
 *     summary: Email the signed-in approver a code for this payroll as it is now
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/approve:
 *   post:
 *     summary: Approve a payroll or a Pay again with the emailed code, and start paying
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/runs/{id}/pay-again:
 *   post:
 *     summary: Ask for failed payments to be made again (preparers); someone else approves
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/payslips/{id}/pdf:
 *   get:
 *     summary: Any payslip of the organization as a PDF
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/reports/paye:
 *   get:
 *     summary: An approved month's PAYE by tax state (.xlsx)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/reports/pension:
 *   get:
 *     summary: An approved month's pension and housing fund contributions (.xlsx)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/me/payslips:
 *   get:
 *     summary: The signed-in person's own settled payslips
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/me/payslips/{id}/pdf:
 *   get:
 *     summary: One of the signed-in person's own payslips as a PDF
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/status', handle(anyone, (req) => access.status(req)));
require('./payrollWalletRoutes')(router, handle, lookupLimit);
router.get('/settings', handle(hr, (req, organizationId) => settings.organizationSettings(organizationId)));
router.put('/settings', handle(preparer, (req, organizationId) => settings.saveOrganizationSettings(req.user, organizationId, req.body)));
router.get('/people', handle(hr, (req, organizationId) => people.list(organizationId, req.query)));
router.put('/people/:userId', handle(preparer, (req, organizationId) => people.save(req.user, organizationId, req.params.userId, req.body)));
router.get('/banks', handle(payeeWhenOn, () => require('../services/payroll/fairsure').banks()));
router.post('/bank-lookup', lookupLimit, handle(payeeWhenOn, (req) => bankAccounts.lookup(req.body)));
router.get('/me/bank-account', handle(payee, (req, organizationId) => bankAccounts.mine(organizationId, req.user.user_id)));
router.put('/me/bank-account', lookupLimit, handle(payeeWhenOn, (req, organizationId) => bankAccounts.saveMine(req.user, organizationId, req.body)));
router.get('/bank-changes', handle(hr, (req, organizationId) => bankAccounts.changes(req.user, organizationId)));
router.post('/bank-changes/:id', handle(hr, (req, organizationId) => bankAccounts.decide(req.user, organizationId, req.params.id, req.body)));
router.get('/runs', handle(hr, (req, organizationId) => runs.list(organizationId, req.query)));
router.post('/runs', handle(preparer, (req, organizationId) => runs.create(req.user, organizationId, req.body)));
router.get('/runs/:id', handle(hr, (req, organizationId) => runs.get(organizationId, req.params.id, req.query)));
router.put('/runs/:id/payslips/:payslipId', handle(preparer, (req, organizationId) => runs.editPayslip(req.user, organizationId, req.params.id, req.params.payslipId, req.body)));
router.post('/runs/:id/refresh', handle(preparer, (req, organizationId) => runs.refresh(req.user, organizationId, req.params.id, req.body)));
router.post('/runs/:id/submit', handle(preparer, (req, organizationId) => runs.submit(req.user, organizationId, req.params.id, req.body)));
router.post('/runs/:id/return', handle(hr, (req, organizationId, rights) => runs.sendBack(req.user, organizationId, req.params.id, req.body, rights)));
router.post('/runs/:id/cancel', handle(preparer, (req, organizationId) => runs.cancel(req.user, organizationId, req.params.id, req.body)));
router.get('/runs/:id/approval', handle(hr, (req, organizationId) => approval.preview(req, organizationId, req.params.id)));
router.post('/runs/:id/approval-code', handle(hr, (req, organizationId) => approval.sendCode(req, organizationId, req.params.id, req.body)));
router.post('/runs/:id/approve', handle(hr, (req, organizationId) => approval.approve(req, organizationId, req.params.id, req.body)));
router.post('/runs/:id/pay-again', handle(preparer, (req, organizationId) => approval.payAgain(req.user, organizationId, req.params.id, req.body)));
router.get('/payslips/:id/pdf', handle(hr, (req, organizationId) => runs.payslipPdf(organizationId, req.params.id), sendPdf));
for (const kind of ['paye', 'pension']) router.get(`/reports/${kind}`, handle(hr, (req, organizationId) => reports.report(req.user, organizationId, kind, req.query.period), sendXlsx));
router.get('/me/payslips', handle(payee, (req, organizationId) => runs.mine(organizationId, req.user.user_id)));
router.get('/me/payslips/:id/pdf', handle(payee, (req, organizationId) => runs.minePdf(organizationId, req.user.user_id, req.params.id), sendPdf));

module.exports = router;

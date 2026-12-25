// /api/payroll (docs/payroll.md, "API"): HR's payroll pages for people with a payroll permission, and each
// person's own bank account. Signed in as an HR member of the selected organization.
const router = require('express').Router();
const { rateLimit } = require('express-rate-limit');
const { authenticate } = require('../middleware/auth');
const { fail } = require('../services/billing/domain');
const access = require('../services/payroll/access');
const settings = require('../services/payroll/settings');
const people = require('../services/payroll/people');
const bankAccounts = require('../services/payroll/bankAccounts');

router.use(authenticate);
// `allow` decides who may call; the handler gets the person and their organization.
const handle = (allow, action) => async (req, res) => {
  try {
    if (!req.tenant) throw fail(409, 'ORGANIZATION_REQUIRED', 'Select an organization first');
    await allow(req);
    res.set('Cache-Control', 'no-store').json({ success: true, data: await action(req, req.tenant.organizationId) });
  } catch (error) {
    // The name and message only: a database error also carries the values it was given.
    if (!error.status) console.error('Payroll request failed:', req.method, req.route?.path, error.name, error.message);
    res.status(error.status || 500).json({ success: false, code: error.code || 'PAYROLL_REQUEST_FAILED', message: error.status ? error.message : 'Payroll request failed. Try again.' });
  }
};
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
 */
router.get('/status', handle(anyone, (req) => access.status(req)));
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

module.exports = router;

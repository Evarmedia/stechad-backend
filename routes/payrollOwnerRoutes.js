// /api/organizations/:organizationId/payroll-wallet (docs/payroll.md, "Withdrawals"): the wallet and its withdrawals for
// the organization's owners, also when the plan lapsed, HR or payroll is off, or the organization is deactivated.
const router = require('express').Router({ mergeParams: true });
const wallets = require('../services/payroll/wallets');
const withdrawals = require('../services/payroll/withdrawals');
const handle = require('./payrollHandle')((req) => req.params.organizationId);

/**
 * @swagger
 * /organizations/{organizationId}/payroll-wallet:
 *   get:
 *     summary: The payroll wallet for the organization's owners. Its withdrawals are under /withdrawals, as in /payroll/withdrawals
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/', handle(withdrawals.requireOwner, (req, organizationId) => wallets.view(organizationId, req.query)));
require('./payrollWithdrawalRoutes')(router, handle, { read: withdrawals.requireOwner, ask: withdrawals.requireOwner, door: withdrawals.asOwner });
module.exports = router;

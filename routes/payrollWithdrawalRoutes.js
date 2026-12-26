// The withdrawals of a payroll wallet, the same behind both doors (services/payroll/withdrawals.js).
const withdrawals = require('../services/payroll/withdrawals');

/**
 * @swagger
 * /payroll/withdrawals:
 *   get:
 *     summary: Money withdrawn from the payroll wallet to the company account, newest first
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     summary: Ask for a withdrawal of an amount or everything (preparers); someone else approves
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/withdrawals/{id}/cancel:
 *   post:
 *     summary: Cancel a withdrawal that waits for approval
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/withdrawals/{id}/approval:
 *   get:
 *     summary: What approving would send, with the wallet's balance now and everything in the way
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/withdrawals/{id}/approval-code:
 *   post:
 *     summary: Email the signed-in approver a code for this withdrawal
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/withdrawals/{id}/approve:
 *   post:
 *     summary: Approve a withdrawal with the emailed code, and send it
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 */
module.exports = (router, handle, { read, ask, door }) => {
  router.get('/withdrawals', handle(read, (req) => withdrawals.list(door(req), req.query)));
  router.post('/withdrawals', handle(ask, (req) => withdrawals.ask(door(req), req.body)));
  router.post('/withdrawals/:id/cancel', handle(read, (req) => withdrawals.cancel(door(req), req.params.id, req.body)));
  router.get('/withdrawals/:id/approval', handle(read, (req) => withdrawals.preview(door(req), req.params.id)));
  router.post('/withdrawals/:id/approval-code', handle(read, (req) => withdrawals.sendCode(door(req), req.params.id, req.body)));
  router.post('/withdrawals/:id/approve', handle(read, (req) => withdrawals.approve(door(req), req.params.id, req.body)));
};

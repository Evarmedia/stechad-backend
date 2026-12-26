// /api/payroll/application, /api/payroll/wallet and /api/payroll/withdrawals (docs/payroll.md), added to the payroll router,
// which signs people in and answers errors.
const multer = require('multer');
const { fail } = require('../services/billing/domain');
const applications = require('../services/payroll/applications');
const wallets = require('../services/payroll/wallets');
const withdrawals = require('../services/payroll/withdrawals');

// One file, held in memory; the service checks its real type from its first bytes.
const file = multer({ storage: multer.memoryStorage(), limits: { fileSize: applications.MAX_FILE_BYTES, files: 1, fields: 5 } }).single('file');
// Read inside the handler, so only people who may add a document can make the server hold one.
async function upload(req, organizationId) {
  await new Promise((resolve, reject) => { file(req, req.res, (error) => {
    if (!error) return resolve();
    return reject(error.code === 'LIMIT_FILE_SIZE' ? fail(413, 'PAYROLL_DOCUMENT_TOO_LARGE', 'Documents can be up to 5 MB') : fail(400, 'PAYROLL_DOCUMENT_INVALID', 'Send one document in the "file" field'));
  }); });
  return applications.upload(req, organizationId);
}

/**
 * @swagger
 * /payroll/application:
 *   get:
 *     summary: The organization's wallet application (preparers)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     summary: Save the company and director details of the draft
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/application/withdrawal-account:
 *   put:
 *     summary: Set the company bank account the wallet's money can go back to
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/application/documents:
 *   post:
 *     summary: Add or replace the CAC certificate, proof of address or director's ID
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/application/documents/{id}:
 *   delete:
 *     summary: Remove a document from the draft
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/application/submit:
 *   post:
 *     summary: Accept the payroll terms and send the application to STECHAD (organization owners and admins)
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/application/reopen:
 *   post:
 *     summary: Pull a submitted application back to draft while nobody has decided
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 * /payroll/wallet:
 *   get:
 *     summary: The organization's payroll wallet, its balance and its transactions
 *     tags: [Payroll]
 *     security: [{ bearerAuth: [] }]
 */
module.exports = (router, handle, lookupLimit) => {
  const applicant = applications.requireApplicant;
  router.get('/application', handle(applicant, applications.view));
  router.put('/application', handle(applicant, applications.save));
  router.put('/application/withdrawal-account', lookupLimit, handle(applicant, applications.saveWithdrawalAccount));
  router.post('/application/documents', handle(applicant, upload));
  router.delete('/application/documents/:id', handle(applicant, applications.removeDocument));
  router.post('/application/submit', handle(applicant, applications.submit));
  router.post('/application/reopen', handle(applicant, applications.reopen));
  router.get('/wallet', handle(wallets.requireReader, (req, organizationId) => wallets.view(organizationId, req.query)));
  require('./payrollWithdrawalRoutes')(router, handle, { read: wallets.requireReader, ask: withdrawals.requireAsker, door: withdrawals.fromHR });
};

const router = require('express').Router();
// Public: Fairsure signs the exact bytes, so the body stays raw and is only read once the signature fits.
router.post('/fairsure', require('express').raw({ type: () => true, limit: '64kb' }), async (req, res) => {
  try { await require('../services/payroll/payments').webhook(req.body, req.headers); res.json({ success: true }); }
  catch (error) {
    if (!error.status) console.error('Payroll webhook failed:', error.name, error.message);
    res.status(error.status || 503).json({ success: false, code: error.code || 'PAYROLL_WEBHOOK_RETRY_REQUIRED', message: error.status ? error.message : 'Payroll event could not be processed' });
  }
});
module.exports = router;

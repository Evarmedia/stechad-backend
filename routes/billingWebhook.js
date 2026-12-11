const router = require('express').Router();
// Public, signed processor callbacks: no identity or tenant header. /paystack keeps its existing URL.
router.post('/:providerKey', require('express').raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
  try { res.json({ success: true, data: await require('../services/billing/payments').webhook(req.params.providerKey, req.body, req.headers) }); }
  catch (error) { res.status(error.status || 503).json({ success: false, code: error.code || 'PAYMENT_WEBHOOK_RETRY_REQUIRED', message: error.status ? error.message : 'Payment event could not be processed' }); }
});
module.exports = router;

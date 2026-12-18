// The signed-in person's own account: their data export (and, later, account deletion).
const router = require('express').Router();
const { authenticateIdentity } = require('../middleware/auth');
const exports_ = require('../services/dataExport');
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (error) { if (!error.status) console.error(`Account request failed: ${req.method} ${req.baseUrl}${req.route?.path || ''}:`, error.name, error.message); res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Account request failed. Try again.', code: error.code, retry_at: error.retry_at }); } };
router.use(authenticateIdentity);
router.get('/exports', wrap(async (req, res) => res.json({ success: true, data: { exports: await exports_.list(req.user, { kind: 'personal' }) } })));
router.post('/exports', wrap(async (req, res) => res.status(202).json({ success: true, data: { export: await exports_.request(req.user, { kind: 'personal' }) } })));
router.get('/exports/:exportId/download', wrap(async (req, res) => res.json({ success: true, data: await exports_.downloadUrl(req.user, { kind: 'personal', exportId: req.params.exportId }) })));
module.exports = router;

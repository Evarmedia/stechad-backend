// The signed-in person's own account: their data export and account deletion.
const router = require('express').Router();
const { authenticateIdentity } = require('../middleware/auth');
const dataExports = require('../services/dataExport');
const wrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (error) { if (!error.status) console.error(`Account request failed: ${req.method} ${req.baseUrl}${req.route?.path || ''}:`, error.name, error.message); res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Account request failed. Try again.', code: error.code, retry_at: error.retry_at, organizations: error.organizations }); } };
router.use(authenticateIdentity);
router.get('/exports', wrap(async (req, res) => res.json({ success: true, data: await dataExports.list(req.user, { kind: 'personal' }) })));
router.post('/exports', wrap(async (req, res) => res.status(202).json({ success: true, data: { export: await dataExports.request(req.user, { kind: 'personal' }) } })));
router.get('/exports/:exportId/download', wrap(async (req, res) => res.json({ success: true, data: await dataExports.downloadUrl(req.user, { kind: 'personal', exportId: req.params.exportId }) })));
const deletion = require('../services/accountDeletion');
router.get('/deletion', wrap(async (req, res) => res.json({ success: true, data: await deletion.check(req.user) })));
router.post('/deletion-code', wrap(async (req, res) => res.json({ success: true, data: await deletion.requestCode(req.user, { confirmation: req.body?.confirmation }) })));
router.post('/delete', wrap(async (req, res) => res.json({ success: true, data: await deletion.remove(req.user, { confirmation: req.body?.confirmation, code: req.body?.code }) })));
module.exports = router;

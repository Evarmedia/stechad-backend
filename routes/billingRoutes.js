const router = require('express').Router();
const subscriptions = require('../services/billing/subscriptions');
const payments = require('../services/billing/payments');
const access = require('../services/productAccess');
const base = '/organizations/:organizationId/billing';
router.use(base, require('../middleware/auth').authenticateIdentity);
const wrap = handler => async (req, res) => {
  try {
    access.uuid(req.params.organizationId);
    if (req.headers['x-organization-id'] !== undefined && req.headers['x-organization-id'] !== req.params.organizationId) throw access.fail(400, 'BILLING_ORGANIZATION_CONFLICT');
    require('../middleware/organization').validateOrganizationInput(req, { organizationId: req.params.organizationId });
    if (req.params.productKey) access.productKey(req.params.productKey, true);
    res.json({ success: true, data: await handler(req) });
  } catch (error) {
    res.status(error.status || (error.name === 'SequelizeUniqueConstraintError' ? 409 : 500)).json({ success: false, code: error.code || 'BILLING_REQUEST_FAILED', message: error.status ? error.message : 'Billing request failed' });
  }
};
// The signed-in person's own billing facts; no organization involved (Get started runs before one exists).
router.get('/billing/account', require('../middleware/auth').authenticateIdentity, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); res.json({ success: true, data: { trial_used: await subscriptions.trialUsedBy(req.identity) } }); }
  catch { res.status(500).json({ success: false, code: 'BILLING_REQUEST_FAILED', message: 'Billing request failed' }); }
});
router.get(base, wrap(req => subscriptions.summary(req.identity, req.params.organizationId)));
router.get(base + '/plans', wrap(async req => { await access.requireMember(req.identity.user_id, req.params.organizationId); return { plans: await subscriptions.plans() }; }));
router.post(base + '/products/:productKey/trial', wrap(req => subscriptions.trial(req.identity, req.params.organizationId, req.body)));
router.post(base + '/products/:productKey/quote', wrap(req => subscriptions.quote(req.identity, req.params.organizationId, req.body)));
router.post(base + '/products/:productKey/changes', wrap(req => subscriptions.change(req.identity, req.params.organizationId, req.body)));
router.post(base + '/products/:productKey/cancellation', wrap(req => subscriptions.cancel(req.identity, req.params.organizationId, req.body)));
router.post(base + '/products/:productKey/renewal-preference', wrap(req => subscriptions.renewalPreference(req.identity, req.params.organizationId, req.body)));
router.post(base + '/products/:productKey/checkout', wrap(req => payments.checkout(req.identity, req.params.organizationId, req.body)));
router.post(base + '/invoices/:invoiceId/payments', wrap(req => payments.payInvoice(req.identity, req.params.organizationId, req.params.invoiceId, req.body)));
router.post(base + '/invoices/:invoiceId/discard', wrap(req => payments.discardCheckout(req.identity, req.params.organizationId, req.params.invoiceId)));
router.post(base + '/payments/:reference/verify', wrap(req => payments.verify(req.identity, req.params.organizationId, req.params.reference, req.body || {})));
module.exports = router;

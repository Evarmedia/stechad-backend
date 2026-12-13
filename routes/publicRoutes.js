// Routes for the public marketing sites: no sign-in and never an organization.
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const subscriptions = require('../services/billing/subscriptions');
const access = require('../services/productAccess');

const PLAN_FIELDS = ['plan_id', 'product_key', 'plan_key', 'version', 'name', 'currency', 'base_amount_minor', 'seat_amount_minor', 'included_seats', 'max_seats', 'trial_days', 'features'];
const publicPlan = plan => Object.fromEntries(PLAN_FIELDS.map(key => [key, plan[key] ?? null]));
const fail = (res, error) => res.status(error.status || 500).json({ success: false, code: error.code || 'PUBLIC_REQUEST_FAILED', message: error.status ? error.message : 'Request failed' });

router.get('/billing/plans', rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false }), async (req, res) => {
  try {
    const product = access.productKey(String(req.query.product || 'hr'));
    const plans = (await subscriptions.plans()).filter(plan => plan.product_key === product).map(publicPlan);
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ success: true, data: { product_key: product, plans } });
  } catch (error) { fail(res, error); }
});

const demoRequests = require('../services/demoRequests');
router.post('/demo-requests', rateLimit({ windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false }), async (req, res) => {
  try { res.status(201).json({ success: true, data: await demoRequests.submit(req) }); } catch (error) { fail(res, error); }
});

// Organization talent pages: only published pages of organizations whose plan includes them.
const talentPages = require('../services/talentPage');
const pageLimit = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });
router.get('/talent-pages/:slug', pageLimit, async (req, res) => {
  try { const data = await talentPages.publicView(req.params.slug); res.set('Cache-Control', 'public, max-age=60'); res.json({ success: true, data }); }
  catch (error) { fail(res, error); }
});
router.get('/talent-pages/:slug/media/:fileId', pageLimit, async (req, res) => {
  try { res.set('Cache-Control', 'public, max-age=300'); res.redirect(302, await talentPages.publicMediaUrl(req.params.slug, req.params.fileId)); }
  catch (error) { fail(res, error); }
});

module.exports = router;
module.exports.fail = fail;

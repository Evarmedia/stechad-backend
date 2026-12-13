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
router.get('/talent-pages/:slug/jobs/:jobId', pageLimit, async (req, res) => {
  try { const data = await talentPages.publicJob(req.params.slug, req.params.jobId); res.set('Cache-Control', 'public, max-age=60'); res.json({ success: true, data }); }
  catch (error) { fail(res, error); }
});
// Whether an invite link's code still works. The code is a long random secret, so this reveals nothing guessable.
router.get('/talent-pages/:slug/invites/:code', pageLimit, async (req, res) => {
  try { const data = await require('../services/talentInvites').publicInvite(req.params.slug, req.params.code); res.set('Cache-Control', 'no-store'); res.json({ success: true, data }); }
  catch (error) { fail(res, error); }
});
// Joining a talent pool: a signed-in, verified person agrees to share their details with this organization.
const multer = require('multer');
const cvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 10 } }).single('cv');
const joinLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.user.user_id, handler: (req, res) => res.status(429).json({ success: false, code: 'TALENT_POOL_RATE_LIMITED', message: 'Too many attempts. Try again in a few minutes.' }) });
router.post('/talent-pages/:slug/join', require('../middleware/auth').authenticateIdentity, joinLimit, (req, res, next) => cvUpload(req, res, (error) => {
  if (!error) return next();
  fail(res, error.code === 'LIMIT_FILE_SIZE' ? Object.assign(new Error('Your CV can be up to 5 MB'), { status: 413, code: 'TALENT_POOL_CV_TOO_LARGE' }) : Object.assign(new Error('Upload one PDF as your CV'), { status: 400, code: 'TALENT_POOL_CV_INVALID' }));
}), async (req, res) => {
  try { res.status(201).json({ success: true, data: await require('../services/talentPool').join(req.user, req.params.slug, req.body || {}, req.file) }); }
  catch (error) { fail(res, error); }
});

module.exports = router;
module.exports.fail = fail;

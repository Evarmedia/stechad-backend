// Link-preview pages for chat and social bots. The frontend host redirects only those bots here, from
// /talent/:slug and /talent/:slug/jobs/:jobId on the app origin; everyone else gets the app.
const express = require('express');
const rateLimit = require('express-rate-limit');
const preview = require('../services/talentPreview');

const router = express.Router();
router.use(rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false }));

async function sendPreview(req, res, next) {
  try {
    const { status, html, maxAge, noindex } = await preview.render({ slug: req.params.slug, jobId: req.params.jobId, requestOrigin: `${req.protocol}://${req.get('host')}` });
    res.status(status).set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=600`,
      'X-Robots-Tag': noindex ? 'noindex' : 'all',
    }).send(html);
  } catch (error) { next(error); }
}
router.get('/:slug', sendPreview);
router.get('/:slug/jobs/:jobId', sendPreview);

module.exports = router;

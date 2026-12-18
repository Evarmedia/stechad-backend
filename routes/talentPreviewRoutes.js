// Link-preview pages for chat and social bots. The frontend host redirects only those bots here, from
// /talent/:slug and /talent/:slug/jobs/:jobId on the app origin; everyone else gets the app.
const express = require('express');
const rateLimit = require('express-rate-limit');
const preview = require('../services/talentPreview');

const router = express.Router();
router.use(rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false }));

async function send(req, res) {
  const { status, html, maxAge, noindex } = await preview.render({
    slug: req.params.slug,
    jobId: req.params.jobId,
    apiOrigin: `${req.protocol}://${req.get('host')}`,
    origin: preview.appOrigin(),
  });
  res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': `public, max-age=${maxAge}, stale-while-revalidate=600`,
    'X-Robots-Tag': noindex ? 'noindex' : 'all',
  }).send(html);
}
router.get('/:slug', send);
router.get('/:slug/jobs/:jobId', send);

module.exports = router;

// Link previews for public talent pages. Chat apps and social sites don't run JavaScript, so the
// frontend host sends their bots here (see the frontend's generated .htaccess). They get a small page
// carrying the title, description and image; people keep getting the app.
const DEFAULT_DESCRIPTION = 'Join this organization\'s talent pool on STECHAD.';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Markdown links, emphasis and extra spaces removed, cut to a preview's length.
const plain = (text = '') => String(text).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*(?:#+|>+)\s*/gm, '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
const absolute = (value, base) => { try { return value ? new URL(value, base).href : null; } catch { return null; } };

function previewFor({ page, job, pageUrl, apiOrigin }) {
  if (!page) return { status: 404, title: 'Page not available | STECHAD', description: 'This talent page isn\'t available.', url: pageUrl, image: null, noindex: true };
  const name = page.organization.name;
  const hero = page.content.sections.find((section) => section.type === 'hero');
  const image = absolute(hero?.image_url, apiOrigin) || absolute(page.content.logo_url, apiOrigin);
  if (job) return { status: 200, title: `${job.title} · ${name}`, description: plain(job.description) || `${name} is hiring. Join their talent pool to apply.`, url: pageUrl, image, noindex: page.hide_from_search };
  return { status: 200, title: `Join ${name}'s talent pool`, description: plain(hero?.body) || plain(hero?.title) || DEFAULT_DESCRIPTION, url: pageUrl, image, noindex: page.hide_from_search };
}

function previewHtml(preview) {
  const meta = (attribute, key, value) => (value ? `<meta ${attribute}="${key}" content="${escape(value)}">` : '');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>${escape(preview.title)}</title>
${meta('name', 'description', preview.description)}
${preview.noindex ? '<meta name="robots" content="noindex">' : ''}
${meta('property', 'og:type', 'website')}${meta('property', 'og:site_name', 'STECHAD')}
${meta('property', 'og:title', preview.title)}${meta('property', 'og:description', preview.description)}
${meta('property', 'og:url', preview.url)}${meta('property', 'og:image', preview.image)}
${meta('name', 'twitter:card', preview.image ? 'summary_large_image' : 'summary')}
${meta('name', 'twitter:title', preview.title)}${meta('name', 'twitter:description', preview.description)}${meta('name', 'twitter:image', preview.image)}
<link rel="canonical" href="${escape(preview.url)}">
</head><body><h1>${escape(preview.title)}</h1><p>${escape(preview.description)}</p><p><a href="${escape(preview.url)}">Open the page</a></p></body></html>`;
}

// The app origin people open (the shared link), not the backend that answers the bot.
function appOrigin(env = process.env) {
  for (const value of [env.FRONTEND_PROD_URL, env.FRONTEND_URL]) {
    try { if (value) return new URL(value).origin; } catch { /* try the next one */ }
  }
  return null;
}

const notFound = (error) => error?.status === 404;

// Returns { status, html, maxAge, noindex }. `pages` is the talent page service (injected for tests).
async function render({ slug, jobId, apiOrigin, origin }, pages = require('./talentPage')) {
  const base = origin || apiOrigin;
  if (typeof slug !== 'string' || !SLUG.test(slug) || slug.length > 100 || (jobId != null && !ID.test(jobId))) return result(previewFor({ page: null, pageUrl: `${base}/` }), 60);
  // The shared link without its query, so a personal invite code never becomes the canonical address.
  const pageUrl = `${base}/talent/${slug}${jobId ? `/jobs/${jobId}` : ''}`;
  try {
    const page = await pages.publicView(slug).catch((error) => { if (notFound(error)) return null; throw error; });
    const job = page && jobId ? (await pages.publicJob(slug, jobId).catch((error) => { if (notFound(error)) return null; throw error; }))?.job ?? null : null;
    return result(previewFor({ page, job, pageUrl, apiOrigin }), 300);
  } catch {
    // Storage is slow or down: a plain preview now, and a fresh try soon.
    return result({ status: 200, title: 'Talent pool | STECHAD', description: DEFAULT_DESCRIPTION, url: pageUrl, image: null, noindex: false }, 30);
  }
}
const result = (preview, maxAge) => ({ status: preview.status, html: previewHtml(preview), maxAge, noindex: preview.noindex });

module.exports = { escape, plain, previewFor, previewHtml, appOrigin, render };

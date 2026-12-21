// /api/organizations/:organizationId/talent-page: owners, admins and roles with hr.talent_page.manage.
// Page editing, its media library, the talent pool's sign-ups and email invites.
const router = require('express').Router({ mergeParams: true });
const multer = require('multer');
const service = require('../services/talentPage');
const wrap = (fn) => async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); res.json({ success: true, data: await fn(req) }); }
  catch (error) {
    if (!error.status) console.error('Talent page request failed:', req.method, req.route?.path, error.name, error.message);
    res.status(error.status || 500).json({ success: false, code: error.code || 'TALENT_PAGE_REQUEST_FAILED', message: error.status ? error.message : 'Talent page request failed. Try again.' });
  }
};
// One image at a time, held in memory; the service checks its real type from its first bytes.
const image = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }).single('file');
const receive = (req, res, next) => image(req, res, (error) => {
  if (!error) return next();
  const tooLarge = error.code === 'LIMIT_FILE_SIZE';
  res.status(tooLarge ? 413 : 400).json({ success: false, code: tooLarge ? 'TALENT_PAGE_MEDIA_TOO_LARGE' : 'TALENT_PAGE_MEDIA_REQUIRED', message: tooLarge ? 'Images can be up to 5 MB' : 'Send one image in the "file" field' });
});
const org = (req) => req.params.organizationId;
router.get('/', wrap((req) => service.get(req.user, org(req))));
router.put('/draft', wrap((req) => service.saveDraft(req.user, org(req), req.body || {})));
router.post('/publish', wrap((req) => service.publish(req.user, org(req), req.body || {})));
router.post('/unpublish', wrap((req) => service.unpublish(req.user, org(req))));
router.post('/versions/:versionId/restore', wrap((req) => service.restore(req.user, org(req), req.params.versionId)));
router.patch('/settings', wrap((req) => service.settings(req.user, org(req), req.body || {})));
router.get('/media', wrap((req) => service.listMedia(req.user, org(req))));
router.post('/media', receive, wrap((req) => service.uploadMedia(req.user, org(req), req.file)));
router.delete('/media/:fileId', wrap((req) => service.deleteMedia(req.user, org(req), req.params.fileId)));
// Sign-ups to the talent pool, decided by the same people who edit the page.
const signups = require('../services/talentSignups');
router.get('/sign-ups', wrap((req) => signups.list(req.user, org(req), req.query || {})));
router.get('/sign-ups/summary', wrap((req) => signups.summary(req.user, org(req))));
router.get('/sign-ups/:talentId/cv', wrap((req) => signups.cvUrl(req.user, org(req), req.params.talentId)));
router.post('/sign-ups/:talentId/decision', wrap((req) => signups.decide(req.user, org(req), req.params.talentId, req.body || {})));
router.post('/sign-ups/:talentId/duplicates/:otherTalentId/dismiss', wrap((req) => signups.dismissDuplicate(req.user, org(req), req.params.talentId, req.params.otherTalentId)));
// Email invites to the talent pool.
const invites = require('../services/talentInvites');
router.get('/invites', wrap((req) => invites.list(req.user, org(req), req.query || {})));
router.post('/invites', wrap((req) => invites.send(req.user, org(req), req.body || {})));
router.post('/invites/:inviteId/resend', wrap((req) => invites.resend(req.user, org(req), req.params.inviteId)));
router.post('/invites/:inviteId/revoke', wrap((req) => invites.revoke(req.user, org(req), req.params.inviteId)));
module.exports = router;

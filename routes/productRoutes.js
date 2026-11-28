const router = require('express').Router();
const service = require('../services/productAccess');
router.use(['/products', '/organizations/:organizationId/products'], require('../middleware/auth').authenticateIdentity);
const wrap = (handler) => async (req, res) => {
  try {
    const org = req.params.organizationId;
    if (org) {
      if (req.headers['x-organization-id'] !== undefined && req.headers['x-organization-id'] !== org) throw service.fail(400, 'PRODUCT_ORGANIZATION_CONFLICT');
      require('../middleware/organization').validateOrganizationInput(req, { organizationId: org });
    }
    res.json({ success: true, data: await handler(req) });
  } catch (error) { res.status(error.status || (error.name === 'SequelizeUniqueConstraintError' ? 409 : 500)).json({ success: false, code: error.code || 'PRODUCT_REQUEST_FAILED', message: error.status ? error.message : 'Product request failed' }); }
};
router.get('/products', wrap(async () => ({ products: await service.listCatalog() })));
const base = '/organizations/:organizationId/products';
router.get(base, wrap((req) => service.listOrganization(req.identity.user_id, req.params.organizationId)));
router.post(base + '/:productKey/activate', wrap((req) => service.activate({ actor: req.identity, organizationId: req.params.organizationId, productKey: req.params.productKey })));
router.get(base + '/:productKey/access', wrap((req) => service.management(req.identity.user_id, req.params.organizationId, req.params.productKey)));
router.put(base + '/:productKey/assignments/:membershipId', wrap(async (req) => {
  service.productKey(req.params.productKey, true);
  return { assignment: service.assignmentView(await service.setAssignment({ actor: req.identity, organizationId: req.params.organizationId, membershipId: req.params.membershipId, roleId: req.body.role_id, status: req.body.status })) };
}));
router.post(base + '/:productKey/roles', wrap((req) => { service.productKey(req.params.productKey, true); return service.editRole({ actor: req.identity, organizationId: req.params.organizationId, input: req.body }); }));
router.patch(base + '/:productKey/roles/:roleId', wrap((req) => { service.productKey(req.params.productKey, true); return service.editRole({ actor: req.identity, organizationId: req.params.organizationId, roleId: req.params.roleId, input: req.body }); }));
router.get(base + '/:productKey/template-preview', wrap((req) => service.preview(req.identity.user_id, req.params.organizationId, req.params.productKey)));
router.post(base + '/:productKey/template-adoptions', wrap((req) => { service.productKey(req.params.productKey, true); return service.adopt({ actor: req.identity, organizationId: req.params.organizationId, input: req.body }); }));
module.exports = router;

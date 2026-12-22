// Stechad Assistant (Chunk 8, #43): GET for the panel's actions and starters, POST to send a message.
// Signed in as an HR member of the selected organization; the gateway checks AI, the plan and the allowance.
const express = require('express');
const { authenticate } = require('../middleware/auth');
const assistant = require('../services/assistant');

const router = express.Router();
router.use(authenticate);
const handle = (action, label) => async (req, res) => {
  try {
    const organizationId = req.tenant?.organizationId;
    if (!organizationId) return res.status(409).json({ success: false, message: 'Select an organization first.', code: 'ORGANIZATION_REQUIRED' });
    res.json({ success: true, data: await action(req, organizationId) });
  } catch (error) {
    if (!error.status) console.error(`${label} failed:`, error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The assistant could not answer. Try again.', code: error.code, retry_at: error.retry_at });
  }
};

/**
 * @swagger
 * /assistant:
 *   get:
 *     summary: The Stechad Assistant's actions for this person and a few starter questions
 *     tags: [Assistant]
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     summary: Send the conversation; the assistant looks things up with the person's own access and answers
 *     tags: [Assistant]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, required: [messages], properties: { messages: { type: array, items: { type: object, properties: { role: { type: string, enum: [user, assistant] }, text: { type: string } } } } } }
 */
router.get('/', handle((req, organizationId) => assistant.overview({ actor: req.user, organizationId }), 'Assistant overview'));
router.post('/', handle(async (req, organizationId) => {
  const organization = await require('../models').Organization.findByPk(organizationId, { attributes: ['name'] });
  return assistant.converse({ actor: req.user, organizationId, organizationName: organization?.name, messages: req.body?.messages });
}, 'Assistant'));

module.exports = router;

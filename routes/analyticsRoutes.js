const express = require('express');
/**
 * @swagger
 * tags:
 *   name: Analytics
 *   description: Platform analytics and reporting endpoints (Admin only)
 */

const { authenticate, authorize } = require('../middleware/auth');
const {
  getUserAnalytics,
  getJobAnalytics,
  getApplicationAnalytics,
  getPlatformAnalytics
} = require('../controllers/analyticsController');

const router = express.Router();

// All routes require authentication and admin role
router.use(authenticate, (req,res,next) => (process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? require('../middleware/auth').authorizePermission('hr.analytics') : authorize('admin'))(req,res,next));

/**
 * @swagger
 * /analytics/users:
 *   get:
 *     summary: Get user analytics data
 *     tags: [Analytics]
 *     parameters:
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [day, week, month, quarter, year]
 *           default: month
 *         description: Time period for analytics
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date
 *         description: Start date for custom period
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date
 *         description: End date for custom period
 *     responses:
 *       200:
 *         description: User analytics data retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     total_users:
 *                       type: integer
 *                       example: 1250
 *                     new_users:
 *                       type: integer
 *                       example: 45
 *                     active_users:
 *                       type: integer
 *                       example: 890
 *                     user_growth:
 *                       type: number
 *                       format: decimal
 *                       example: 12.5
 *                     role_distribution:
 *                       type: object
 *                       properties:
 *                         talents:
 *                           type: integer
 *                           example: 800
 *                         project_managers:
 *                           type: integer
 *                           example: 400
 *                         admins:
 *                           type: integer
 *                           example: 50
 *                     registration_trends:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           date:
 *                             type: string
 *                             format: date
 *                           count:
 *                             type: integer
 */
router.get('/users', getUserAnalytics);

// Ask your data (#27): questions about the organization's HR data, answered with a chart, a table and
// a short summary. The query runs here; the AI only picks it from a fixed catalog.
const askData = require('../services/ai/tasks/askData');
const askHandler = (action, label) => async (req, res) => {
  try { res.json({ success: true, data: await action({ organizationId: req.tenant?.organizationId, userId: req.identity.user_id, body: req.body, params: req.params }) }); }
  catch (error) {
    if (!error.status) console.error(`${label} failed:`, error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The question could not be answered. Try again.', code: error.code, retry_at: error.retry_at });
  }
};
/**
 * @swagger
 * /analytics/ask:
 *   get:
 *     summary: What Ask your data can answer for this organization (areas in the plan, suggested questions)
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: '{ areas[], not_in_plan[], suggestions[] }'
 *       403:
 *         description: No analytics permission, or the plan lacks analytics (FEATURE_NOT_ENTITLED)
 *   post:
 *     summary: Ask a question about the organization's HR data; returns a chart, table and summary. One AI request.
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [question]
 *             properties:
 *               question: { type: string, maxLength: 500 }
 *               thread_id: { type: string, format: uuid, description: 'Ask a follow-up in this saved thread (up to 10 questions). Without it, a new thread starts.' }
 *     responses:
 *       200:
 *         description: '{ supported: true, thread_id, entry, question, title, answer, chart, plan, explanation, result: { columns, rows, unit, truncated } } or { supported: false, question, message, suggestions[] }'
 *       400:
 *         description: Invalid question or thread too long (VALIDATION_ERROR)
 *       403:
 *         description: No analytics permission, plan without analytics or AI, or AI turned off by the organization
 *       409:
 *         description: AI requests for this billing period are used up (AI_QUOTA_EXHAUSTED, with retry_at)
 *       502:
 *         description: The AI answer could not be used (AI_OUTPUT_INVALID)
 *       503:
 *         description: AI paused or unavailable (AI_DISABLED, AI_SPEND_CAP, AI_UNAVAILABLE)
 */
router.get('/ask', askHandler(askData.overview, 'Ask your data overview'));
router.post('/ask', askHandler(askData.ask, 'Ask your data'));
/**
 * @swagger
 * /analytics/ask/threads:
 *   get:
 *     summary: Your Ask your data history in this organization (newest first, up to 100 threads)
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *   delete:
 *     summary: Delete all of your Ask your data history in this organization
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 * /analytics/ask/threads/{thread_id}:
 *   get:
 *     summary: Open a saved thread; its plans run again on today's data, with no AI and nothing counted
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: thread_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *   delete:
 *     summary: Delete one saved thread
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 */
router.get('/ask/threads', askHandler(askData.threads, 'Ask your data history'));
router.delete('/ask/threads', askHandler(askData.deleteThreads, 'Ask your data history delete'));
router.get('/ask/threads/:thread_id', askHandler(askData.openThread, 'Ask your data thread'));
router.delete('/ask/threads/:thread_id', askHandler(askData.deleteThread, 'Ask your data thread delete'));
/**
 * @swagger
 * /analytics/ask/pins:
 *   get:
 *     summary: Your pinned answers in this organization, run again on today's data with no AI and nothing counted
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: '{ pins: [{ pin_id, title, thread_id (null once the thread is deleted), entry, available, chart, plan, explanation, result }], limit }'
 *   post:
 *     summary: Pin an answered question from your history to your admin dashboard (up to 8). Pinning it again returns the same pin.
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [thread_id, entry]
 *             properties:
 *               thread_id: { type: string, format: uuid }
 *               entry: { type: integer, description: 'The answer\'s position in its thread, from 0' }
 *     responses:
 *       200:
 *         description: '{ pin_id, thread_id, entry }'
 *       404:
 *         description: The answer is no longer in your history (ASK_THREAD_NOT_FOUND)
 *       409:
 *         description: 8 pins already (ASK_PIN_LIMIT)
 * /analytics/ask/pins/order:
 *   put:
 *     summary: Reorder your pins; pin_ids must list each of them once
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [pin_ids]
 *             properties:
 *               pin_ids: { type: array, items: { type: string, format: uuid } }
 * /analytics/ask/pins/{pin_id}:
 *   delete:
 *     summary: Remove a pin from your dashboard
 *     tags: [Analytics]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: pin_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 */
router.get('/ask/pins', askHandler(askData.pinned, 'Ask your data pins'));
router.post('/ask/pins', askHandler(askData.pinAnswer, 'Ask your data pin'));
router.put('/ask/pins/order', askHandler(askData.orderPins, 'Ask your data pin order'));
router.delete('/ask/pins/:pin_id', askHandler(askData.deletePin, 'Ask your data pin delete'));


/**
 * @swagger
 * /analytics/jobs:
 *   get:
 *     summary: Get job posting analytics data
 *     tags: [Analytics]
 *     parameters:
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [day, week, month, quarter, year]
 *           default: month
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: Job analytics data retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     total_jobs:
 *                       type: integer
 *                       example: 450
 *                     active_jobs:
 *                       type: integer
 *                       example: 120
 *                     completed_jobs:
 *                       type: integer
 *                       example: 280
 *                     average_budget:
 *                       type: number
 *                       format: decimal
 *                       example: 5500.00
 *                     job_types:
 *                       type: object
 *                       properties:
 *                         contract:
 *                           type: integer
 *                         freelance:
 *                           type: integer
 *                         full_time:
 *                           type: integer
 *                         part_time:
 *                           type: integer
 *                     popular_skills:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           skill:
 *                             type: string
 *                           count:
 *                             type: integer
 */
router.get('/jobs', getJobAnalytics);

/**
 * @swagger
 * /analytics/applications:
 *   get:
 *     summary: Get application analytics data
 *     tags: [Analytics]
 *     parameters:
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [day, week, month, quarter, year]
 *           default: month
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: Application analytics data retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     total_applications:
 *                       type: integer
 *                       example: 2500
 *                     pending_applications:
 *                       type: integer
 *                       example: 150
 *                     hired_applications:
 *                       type: integer
 *                       example: 320
 *                     rejection_rate:
 *                       type: number
 *                       format: decimal
 *                       example: 65.5
 *                     average_response_time:
 *                       type: number
 *                       format: decimal
 *                       example: 2.5
 *                     application_trends:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           date:
 *                             type: string
 *                             format: date
 *                           count:
 *                             type: integer
 */
router.get('/applications', getApplicationAnalytics);

/**
 * @swagger
 * /analytics/platform:
 *   get:
 *     summary: Get overall platform metrics and KPIs
 *     tags: [Analytics]
 *     parameters:
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [day, week, month, quarter, year]
 *           default: month
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: Platform metrics retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     revenue:
 *                       type: number
 *                       format: decimal
 *                       example: 125000.00
 *                     commission_earned:
 *                       type: number
 *                       format: decimal
 *                       example: 12500.00
 *                     successful_matches:
 *                       type: integer
 *                       example: 320
 *                     platform_growth:
 *                       type: number
 *                       format: decimal
 *                       example: 15.2
 *                     user_satisfaction:
 *                       type: number
 *                       format: decimal
 *                       example: 4.6
 *                     top_performing_talents:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           talent_id:
 *                             type: integer
 *                           name:
 *                             type: string
 *                           projects_completed:
 *                             type: integer
 *                           rating:
 *                             type: number
 *                             format: decimal
 */
router.get('/platform', getPlatformAnalytics);

module.exports = router;
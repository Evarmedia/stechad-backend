const express = require('express');
/**
 * @swagger
 * tags:
 *   name: Jobs
 *   description: Job management endpoints for viewing and searching job postings
 */

const { authenticate, authorize } = require('../middleware/auth');
const { getPublicJobs, getPublicJobById, getJobs, getJobById, getJobApplicants, getJobStats, updateJob, deleteJob } = require('../controllers/jobsController');

const router = express.Router();
// Signed-in HR job browsing: recruiters manage jobs, talents apply to them.
const organizationJobs = (req, res, next) => (process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? require('../middleware/auth').authorizeAnyPermission('hr.recruitment', 'hr.talent') : authorize('admin', 'project_manager', 'talent'))(req, res, next);
const productRecruitment = (req, res, next) => (process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? require('../middleware/auth').authorizePermission('hr.recruitment') : require('../middleware/auth').authorize('admin', 'project_manager'))(req, res, next);

/**
 * @swagger
 * /jobs:
 *   get:
 *     summary: Get published active jobs with filtering and pagination
 *     tags: [Jobs]
 *     parameters:
 *       - in: query
 *         name: organization_slug
 *         schema:
 *           type: string
 *           default: stechad
 *         description: Public organization careers page slug
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number for pagination
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Number of items per page
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active]
 *         description: Public listings always include only active published jobs
 *       - in: query
 *         name: location
 *         schema:
 *           type: string
 *         description: Filter by location
 *       - in: query
 *         name: employment_type
 *         schema:
 *           type: string
 *           enum: [full-time, contract, part-time]
 *         description: Filter by employment type
 *       - in: query
 *         name: experience_level
 *         schema:
 *           type: string
 *           enum: [entry, intermediate, senior, expert]
 *         description: Filter by experience level
 *       - in: query
 *         name: skills
 *         schema:
 *           type: string
 *         description: Comma-separated list of skills
 *         example: "JavaScript,React,Node.js"
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search in title, description, and company
 *     responses:
 *       200:
 *         description: Jobs retrieved successfully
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
 *                     jobs:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Job'
 *                     pagination:
 *                       $ref: '#/components/schemas/PaginationInfo'
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/', getPublicJobs);

/**
 * @swagger
 * /jobs/{jobs_id}:
 *   get:
 *     summary: Get published active job details by ID
 *     tags: [Jobs]
 *     parameters:
 *       - in: query
 *         name: organization_slug
 *         schema:
 *           type: string
 *           default: stechad
 *         description: Public organization careers page slug
 *       - in: path
 *         name: jobs_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Job ID
 *     responses:
 *       200:
 *         description: Job details retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/Job'
 *       404:
 *         description: Job not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
/**
 * @swagger
 * /jobs/organization:
 *   get:
 *     summary: List the selected organization's jobs (recruiters see every status; talents see active jobs)
 *     tags: [Jobs]
 *     security:
 *       - bearerAuth: []
 * /jobs/organization/{jobs_id}:
 *   get:
 *     summary: Get one of the selected organization's jobs
 *     tags: [Jobs]
 *     security:
 *       - bearerAuth: []
 */
router.get('/organization', authenticate, organizationJobs, getJobs);
router.get('/organization/:jobs_id', authenticate, organizationJobs, getJobById);
router.get('/:jobs_id', getPublicJobById);

/**
 * @swagger
 * /jobs/{jobs_id}/applicants:
 *   get:
 *     summary: Get applicants for specific job
 *     tags: [Jobs]
 *     parameters:
 *       - in: path
 *         name: jobs_id
 *         required: true
 *         schema:
 *           type: string
 *         description: Job ID
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number for pagination
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Number of items per page
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [pending, reviewed, shortlisted, rejected, accepted]
 *         description: Filter by application status
 *     responses:
 *       200:
 *         description: Applicants retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaginationResponse'
 *       404:
 *         description: Job not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/:jobs_id/applicants', authenticate, productRecruitment, getJobApplicants);

/**
 * @swagger
 * /jobs/stats/overview:
 *   get:
 *     summary: Get job statistics and analytics
 *     tags: [Jobs]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Job statistics retrieved successfully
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
 *                     overview:
 *                       type: object
 *                       properties:
 *                         totalJobs:
 *                           type: integer
 *                           example: 150
 *                         activeJobs:
 *                           type: integer
 *                           example: 45
 *                         closedJobs:
 *                           type: integer
 *                           example: 95
 *                         draftJobs:
 *                           type: integer
 *                           example: 10
 *                     employmentTypeStats:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           employment_type:
 *                             type: string
 *                           count:
 *                             type: integer
 *                     experienceLevelStats:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           experience_level:
 *                             type: string
 *                           count:
 *                             type: integer
 *                     recentJobs:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/Job'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/stats/overview', authenticate, productRecruitment, getJobStats);

/**
 * @swagger
 * /jobs/update/{jobs_id}:
 *   put:
 *     summary: Update job posting
 *     tags: [Jobs]
 *     parameters:
 *       - in: path
 *         name: jobs_id
 *         required: true
 *         schema:
 *           type: string
 *         description: Job ID
*     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - title
 *               - company
 *               - location
 *               - description
 *               - employment_type
 *               - salary
 *               - duration
 *               - openings
 *               - experience_level
 *               - skills_required
 *               - requirements
 *               - responsibilities
 *               - deadline
 *             properties:
 *               title:
 *                 type: string
 *                 example: "Expert Rust Developer"
 *               company:
 *                 type: string
 *                 example: "Stechad ltd"
 *               location:
 *                 type: string
 *                 example: "remote"
 *               description:
 *                 type: string
 *                 example: "We are looking for an experienced Rust developer..."
 *               salary:
 *                 type: string
 *                 example: "200EUR"
 *               duration:
 *                 type: string
 *                 example: "6 months"
 *               openings:
 *                 type: number
 *                 example: "1"
 *               employment_type:
 *                 type: string
 *                 enum: ['full-time', 'contract', 'part-time']
 *                 example: "full-time"
 *               experience_level:
 *                 type: string
 *                 enum: [entry, intermediate, senior, expert]
 *                 example: "expert"
 *               skills_required:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["React", "TypeScript", "Node.js"]
 *               requirements:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["12+ years expert experience", "Rust proficiency"]
 *               responsibilities:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["Build clean architecture", "Debug projects"]
 *               status:
 *                 type: string
 *                 enum: [draft, active, closed]
 *                 example: "draft"
 *               deadline:
 *                 type: string
 *                 format: date-time
 *                 example: "2025-10-01T00:00:00Z"
 *     responses:
 *       200:
 *         description: Job updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 *       404:
 *         description: Job not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Server error
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put('/update/:jobs_id', authenticate, productRecruitment, updateJob);
/**
 * @swagger
 * /jobs/ai/draft:
 *   post:
 *     summary: Draft a job post with AI (description, responsibilities, requirements, skills); saves nothing
 *     tags: [Jobs]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title]
 *             properties:
 *               title: { type: string, maxLength: 200 }
 *               company: { type: string, maxLength: 200 }
 *               location: { type: string, maxLength: 200 }
 *               job_type: { type: string }
 *               experience_level: { type: string }
 *               skills: { type: array, items: { type: string } }
 *               notes: { type: string, maxLength: 500 }
 *               skill_options: { type: array, items: { type: string }, description: Skills the draft may suggest }
 *     responses:
 *       200:
 *         description: The draft; counts as one AI request
 *       400:
 *         description: Invalid input (VALIDATION_ERROR)
 *       403:
 *         description: No recruitment access, plan without AI, or AI turned off by the organization
 *       409:
 *         description: AI requests for this billing period are used up (AI_QUOTA_EXHAUSTED, with retry_at)
 *       502:
 *         description: The AI answer could not be used (AI_OUTPUT_INVALID)
 *       503:
 *         description: AI paused or unavailable (AI_DISABLED, AI_SPEND_CAP, AI_UNAVAILABLE)
 */
router.post('/ai/draft', authenticate, productRecruitment, async (req, res) => {
  try { res.json({ success: true, data: await require('../services/ai/tasks/jobDescription').draft({ organizationId: req.tenant?.organizationId, userId: req.identity.user_id, body: req.body }) }); }
  catch (error) {
    if (!error.status) console.error('Job draft failed:', error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The draft could not be made. Try again.', code: error.code, retry_at: error.retry_at });
  }
});

/**
 * @swagger
 * /jobs/{jobs_id}:
 *   delete:
 *     summary: Delete job posting
 *     tags: [Jobs]
 *     parameters:
 *       - in: path
 *         name: jobs_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Job deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.delete('/:jobs_id', authenticate, productRecruitment, deleteJob);

module.exports = router;

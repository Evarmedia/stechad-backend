const express = require('express');
/**
 * @swagger
 * tags:
 *   name: Admin
 *   description: Admin endpoints for platform management and oversight
 */

const { authenticate, authorize, authorizePermission, authorizeApprovalAction } = require('../middleware/auth');
const adminController = require('../controllers/adminController');
const { upload } = require('../middleware/upload');

const router = express.Router();

const { asyncRoute } = require('../utils/http');
const users = require('../controllers/userManagementController');
// All routes require authentication and admin role
router.use(authenticate, authorize('super_admin', 'admin'));

/**
 * @swagger
 * /admin/dashboard:
 *   get:
 *     summary: Get admin dashboard overview
 *     description: People and today's attendance by department, how many clocked in on each of the last 10 working days (people.working_days), applications by stage and by week (applicationsByWeek), totals with 30-day growth, and the latest talents, jobs and projects. Figures for recruitment or projects are null when the plan doesn't include them.
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Dashboard data retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.get('/users', asyncRoute(users.getUsers));
router.delete('/users/:id', asyncRoute(users.deleteUser));
/**
 * @swagger
 * /admin/users/{user_id}/permanent:
 *   delete:
 *     summary: Permanently delete a user account
 *     description: Admin-only. Removes the account and its role profile, clears chat membership and private notifications, and unlinks the user from preserved historical records. This operation cannot be undone.
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: user_id
 *         required: true
 *         description: UUID of the account to permanently delete.
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Account permanently deleted and linked records disconnected.
 *       400:
 *         description: Invalid user ID.
 *       401:
 *         description: Authentication required.
 *       403:
 *         description: Admin access required.
 *       404:
 *         description: User not found or protected Super Admin account.
 *       409:
 *         description: The acting administrator cannot permanently delete their own account.
 */
router.delete('/users/:user_id/permanent', asyncRoute(users.permanentlyDeleteUser));
router.post('/users/:id/restore', asyncRoute(users.restoreUser));
router.put('/users/:id/permissions', asyncRoute(users.updatePermissions));
router.put('/users/:id/employee-id', asyncRoute(users.updateEmployeeId));
/**
 * @swagger
 * /admin/users/{id}/attendance:
 *   get:
 *     summary: Get a person's attendance records
 *     description: Admin-only. Defaults to the current month. Filter by start_date, end_date, status (present, completed, absent, cancelled), punctuality (early, on_time, late) and source (manual, automatic).
 *     tags: [Admin]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: query, name: punctuality, schema: { type: string, enum: [early, on_time, late] } }
 *       - { in: query, name: month, schema: { type: string, example: 2026-12 }, description: "Returns that whole month instead: user, type, first, stats and entries, as on the person's own page. The other filters are ignored." }
 *     responses:
 *       200: { description: Attendance records with their summary and pagination. }
 */
router.get('/users/:id/attendance', asyncRoute(users.getAttendance));
/**
 * @swagger
 * /admin/users/{id}/attendance/{attendance_id}:
 *   patch:
 *     summary: Correct an arrival mark
 *     description: Admin-only, never for your own attendance. Changes early, on time or late; the clock-in time stays as recorded. Written to the audit log as attendance.arrival_corrected.
 *     tags: [Admin]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: attendance_id, required: true, schema: { type: string, format: uuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [punctuality], properties: { punctuality: { type: string, enum: [early, on_time, late] } } }
 *     responses:
 *       200: { description: The corrected record. }
 *       400: { description: Not one of the three marks. }
 *       403: { description: Your own attendance. }
 *       404: { description: No such record for this person. }
 *       409: { description: The day has no mark (a weekend, holiday or cancelled day). }
 */
router.patch('/users/:id/attendance/:attendance_id', asyncRoute(users.updateAttendance));
/**
 * @swagger
 * /admin/users/{id}/attendance/{attendance_id}/trail:
 *   get:
 *     summary: Where someone was on an Interval check-in day
 *     description: The day's places, numbered as on its map, with the stays, the times nothing was recorded and the times the device had no location. Points are deleted after 90 days (`expired`). Also at /staff/attendance/{attendance_id}/trail for the person themselves.
 *     tags: [Admin]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: attendance_id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: "places, stops, kept_days and expired." }
 *       404: { description: No such record for this person. }
 * /admin/users/{id}/attendance/{attendance_id}/map:
 *   get:
 *     summary: The day's places on a map
 *     tags: [Admin]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: attendance_id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: A PNG drawn by Geoapify. }
 *       404: { description: No places were recorded that day. }
 *       502: { description: Geoapify did not answer. }
 */
router.get('/users/:id/attendance/:attendance_id/trail', asyncRoute(users.getAttendanceTrail));
router.get('/users/:id/attendance/:attendance_id/map', asyncRoute(users.getAttendanceMap));
router.get('/audit-logs', asyncRoute(users.getAuditLogs));
router.post('/notifications/broadcast', asyncRoute(users.broadcast));
// Draft with AI for a broadcast: a title and message from a short brief; nothing is sent (services/ai/tasks/broadcastDraft.js).
router.post('/notifications/ai/draft', async (req, res) => {
  try { res.json({ success: true, data: await require('../services/ai/tasks/broadcastDraft').draft({ organizationId: req.tenant?.organizationId, userId: req.identity.user_id, body: req.body }) }); }
  catch (error) {
    if (!error.status) console.error('Broadcast draft failed:', error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The draft could not be written. Try again.', code: error.code, retry_at: error.retry_at });
  }
});
router.get('/dashboard', adminController.getDashboard);

/**
 * @swagger
 * /admin/stats:
 *   get:
 *     summary: Get platform statistics
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Statistics retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.get('/stats', adminController.getStats);

/**
 * @swagger
 * /admin/profile:
 *   put:
 *     summary: Update admin profile (supports avatar upload). Returns a short-lived signed URL if a new avatar is uploaded.
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: string
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               phone_number:
 *                 type: string
 *               city:
 *                 type: string
 *               country:
 *                 type: string
 *               date_of_birth:
 *                 $ref: '#/components/schemas/Birthday'
 *               avatar:
 *                 type: string
 *                 format: binary
 *                 description: Avatar image file (optional). When uploaded, backend stores the GCS object name and returns a signed URL.
 *     responses:
 *       400:
 *         description: Birthday must be a valid month and day in MM-DD format.
 *       200:
 *         description: Profile updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: 'Profile updated successfully'
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     token:
 *                       type: string
 *                       example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...'
 *       404:
 *         description: Admin profile not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       500:
 *         description: Profile update failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.put('/profile', upload.single('avatar'), adminController.updateProfile);

/**
 * @swagger
 * /admin/talents/{talent_id}:
 *   get:
 *     summary: Get specific talent details
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: talent_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Talent details retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.get('/talents/:talent_id', adminController.getTalentDetails);

/**
 * @swagger
 * /admin/talents/toggle-vet:
 *   put:
 *     summary: Vet a talent
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               talent_id:
 *                 type: string
 *                 example: enginer-id-ssishw
 *                 description: ID of the talent to vet
 *               is_vetted:
 *                 type: boolean
 *                 example: true
 *               remark:
 *                 type: string
 *                 example: "Experienced but not Fluent in French"
 *                 description: Vetting status of the talent
 *     responses:
 *       200:
 *         description: Talent vetted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Talent vetted successfully
 *                 data:
 *                   $ref: '#/components/schemas/Talent'
 *       404:
 *         description: Talent not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: Talent not found
 *       500:
 *         description: Failed to vet talent
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: Failed to vet talent
 *                 error:
 *                   type: string
 *                   example: Error message
 */
router.put(
  "/talents/toggle-vet",
  adminController.updateTalentVetting
);

/**
 * @swagger
 * /admin/talents/{talent_id}/ai/vetting-notes:
 *   post:
 *     summary: Prepare vetting notes with AI from the talent's professional profile and CV. Nothing is stored. One AI request.
 *     tags: [Admin]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: talent_id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "{ has_cv, summary, strengths, missing, disagreements, questions }"
 *       403:
 *         description: Plan without AI, or AI turned off by the organization
 *       404:
 *         description: No such talent in this organization (TALENT_NOT_FOUND)
 *       409:
 *         description: AI requests for this billing period are used up (AI_QUOTA_EXHAUSTED, with retry_at)
 *       502:
 *         description: The AI answer could not be used (AI_OUTPUT_INVALID)
 *       503:
 *         description: AI paused or unavailable (AI_DISABLED, AI_SPEND_CAP, AI_UNAVAILABLE)
 */
router.post('/talents/:talent_id/ai/vetting-notes', async (req, res) => {
  try { res.json({ success: true, data: await require('../services/ai/tasks/vettingNotes').prepare({ organizationId: req.tenant?.organizationId, userId: req.identity.user_id, talentId: req.params.talent_id }) }); }
  catch (error) {
    if (!error.status) console.error('Vetting notes failed:', error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The notes could not be prepared. Try again.', code: error.code, retry_at: error.retry_at });
  }
});

/**
 * @swagger
 * /admin/talents/{talent_id}:
 *   delete:
 *     summary: Delete talent account
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: talent_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Talent deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.delete('/talents/:talent_id', adminController.deleteTalent);

/**
 * @swagger
 * /admin/project-managers:
 *   get:
 *     summary: Get all project managers
 *     tags: [Admin]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *       - in: query
 *         name: is_verified
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: Project managers retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.get('/project-managers', adminController.getProjectManagers);

/**
 * @swagger
 * /admin/project-managers/invite:
 *   post:
 *     summary: Invite new project manager
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - first_name
 *               - last_name
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: mishakmanuel@gmail.com
 *               first_name:
 *                 type: string
 *                 example: Mishak
 *               last_name:
 *                 type: string
 *                 example: Mosi
 *     responses:
 *       201:
 *         description: Invitation sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.post('/project-managers/invite', authorizePermission('manage_staff'), adminController.inviteProjectManager);

/**
 * @swagger
 * /admin/project-managers/{project_managers_id}:
 *   get:
 *     summary: Get specific project manager details
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: project_managers_id
 *         required: true
 *         description: The UUID of the project manager
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Project manager details retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 *       400:
 *         description: Invalid project manager ID format. It must be a valid UUID.
 *       404:
 *         description: Project manager not found
 *       500:
 *         description: Internal server error
 */
router.get('/project-managers/:project_managers_id', adminController.getProjectManagerDetails);

/**
 * @swagger
 * /admin/project-managers/{project_managers_id}:
 *   delete:
 *     summary: Delete project manager account
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: project_managers_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Project manager deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.delete('/project-managers/:project_managers_id', adminController.deleteProjectManager);

/**
 * @swagger
 * /admin/talent-vetting:
 *   get:
 *     summary: Get talents pending vetting
 *     tags: [Admin]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *     responses:
 *       200:
 *         description: Pending vetting talents retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 */
router.get('/talent-vetting', adminController.getTalentVetting);

/**
 * @swagger
 * /admin/settings:
 *   get:
 *     summary: Get platform settings
 *     description: Admin-only settings. EMPLOYEE_ID_PREFIX defaults to STE, WORK_START_TIME to 09:00 and LATE_AFTER_MINUTES to 15 when not configured.
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Settings retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   $ref: '#/components/schemas/PlatformSettings'
 */
router.get('/workforce', adminController.getWorkforce);
router.post('/workforce/invite', authorizePermission('manage_staff'), adminController.inviteProjectManager);
// Bulk staff import (13c): the browser sends rows, never the file. See services/workforceImport.js.
const importStep = (step) => [authorizePermission('manage_staff'), async (req, res) => {
  try {
    const organizationId = req.tenant?.organizationId;
    if (!organizationId) return res.status(409).json({ success: false, message: 'Select an organization first.', code: 'ORGANIZATION_REQUIRED' });
    res.json({ success: true, data: await require('../services/workforceImport')[step](req.user, req.body || {}, { organizationId }) });
  } catch (error) {
    if (!error.status) console.error(`Workforce import ${step} failed:`, error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'The import step failed. Try again.' });
  }
}];
router.post('/workforce/import/columns', ...importStep('columns'));
router.post('/workforce/import/check', ...importStep('check'));
router.post('/workforce/import/send', ...importStep('send'));
router.post('/workforce/import/finish', ...importStep('finish'));
router.put('/workforce/users/:user_id', authorizePermission('manage_staff'), adminController.updateWorkforceUser);
router.put('/workforce/approvals/:type/:request_id', authorizeApprovalAction, adminController.reviewWorkforceApproval);
router.get('/departments', adminController.getDepartments);
router.post('/departments', authorizePermission('manage_departments'), adminController.createDepartment);
router.put('/departments/:department_id', authorizePermission('manage_departments'), adminController.updateDepartment);
router.delete('/departments/:department_id', authorizePermission('manage_departments'), adminController.deleteDepartment);
router.post('/holidays', adminController.createHoliday);
router.put('/holidays/:holiday_id', adminController.updateHoliday);
router.delete('/holidays/:holiday_id', adminController.deleteHoliday);
router.post('/kpis', authorizePermission('manage_kpis'), adminController.createKpi);
router.put('/kpis/:kpi_id', authorizePermission('manage_kpis'), adminController.updateKpi);
router.delete('/kpis/:kpi_id', authorizePermission('manage_kpis'), adminController.deleteKpi);
router.post('/kpis/:kpi_id/appraisals', authorizePermission('manage_kpis'), adminController.recordKpiAppraisal);
router.put('/role-permissions/:role_permission_id', adminController.updateRolePermission);
router.get('/roles', authorize('super_admin'), adminController.getRoles);
router.post('/roles', authorize('super_admin'), adminController.createRole);
router.put('/roles/:role_id', authorize('super_admin'), adminController.updateRole);
router.delete('/roles/:role_id', authorize('super_admin'), adminController.deleteRole);

router.get('/settings', adminController.getSettings);

/**
 * @swagger
 * /admin/settings:
 *   put:
 *     summary: Update platform settings
 *     description: Admin-only settings update. EMPLOYEE_ID_PREFIX applies only to newly generated employee IDs; existing and reserved IDs are preserved. WORK_START_TIME and LATE_AFTER_MINUTES apply to new clock-ins only.
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [settings]
 *             properties:
 *               settings:
 *                 $ref: '#/components/schemas/PlatformSettings'
 *     responses:
 *       200:
 *         description: Settings updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Success'
 *       400:
 *         description: Invalid settings object, employee ID prefix, start time or minutes.
 *       403:
 *         description: Admin access required.
 */
router.put('/settings', adminController.updateSettings);

/**
 * @swagger
 * /admin/attendance-type:
 *   get:
 *     summary: How the organization records attendance
 *     description: "current (type standard or interval, interval_minutes, work_end) and next, the change that starts tomorrow, or null."
 *     tags: [Admin]
 *     responses: { 200: { description: The attendance type. } }
 *   put:
 *     summary: Change the attendance type
 *     description: "Starts tomorrow; everyone who clocks in is told in the app. Sending today's type calls a planned change off."
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [type], properties: { type: { type: string, enum: [standard, interval] }, interval_minutes: { type: integer, minimum: 60, maximum: 480, multipleOf: 30 }, work_end: { type: string, example: '17:00' } } }
 *     responses:
 *       200: { description: The attendance type. }
 *       400: { description: Not a type, interval or finish time that can be used. }
 *   delete:
 *     summary: Call off the change planned for tomorrow
 *     tags: [Admin]
 *     responses: { 200: { description: The attendance type. } }
 */
const attendanceType = require('../services/attendanceType');
const answer = (run) => asyncRoute(async (req, res) => res.json({ success: true, data: await run(req) }));
router.get('/attendance-type', answer(() => attendanceType.read()));
router.put('/attendance-type', answer((req) => attendanceType.set(req.user, req.body)));
router.delete('/attendance-type', answer((req) => attendanceType.cancel(req.user)));

module.exports = router;

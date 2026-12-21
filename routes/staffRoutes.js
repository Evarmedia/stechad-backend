const express = require("express");
const { authenticate, authorize, authorizePermission, authorizeAnyPermission, authorizeApprovalAction } = require("../middleware/auth");
const { upload } = require("../middleware/upload");
const staffController = require("../controllers/staffController");
const adminController = require("../controllers/adminController");

const router = express.Router();
const { denySuperAdminPersonalWorkforce } = require("../utils/personalWorkforce");

router.use(authenticate);

// The Staff dashboard has an explicit workspace capability after cutover.
// Common personal HR routes below remain available to other assigned personas.
router.get("/dashboard", (req, res, next) => process.env.PRODUCT_ACCESS_ENFORCED === 'true' ? authorizePermission('hr.staff')(req, res, next) : next(), staffController.getDashboard);
router.get("/approvals", authorizeAnyPermission("approve_leave", "approve_expenses", "verify_receipts", "approve_invoices"), staffController.getApprovalQueue);
router.put("/approvals/:type/:request_id", authorizeApprovalAction, adminController.reviewWorkforceApproval);
router.get("/attendance", denySuperAdminPersonalWorkforce, staffController.getAttendance);
router.post("/attendance/clock-in", denySuperAdminPersonalWorkforce, staffController.clockIn);
router.post("/attendance/clock-out", denySuperAdminPersonalWorkforce, staffController.clockOut);
router.get("/leave", staffController.getLeaveRequests);
router.post("/leave", staffController.submitLeave);
router.get("/expenses", denySuperAdminPersonalWorkforce, staffController.getExpenses);
router.post("/expenses", denySuperAdminPersonalWorkforce, authorizePermission("submit_expenses"), upload.single("receipt"), staffController.submitExpense);
/**
 * @swagger
 * /staff/expenses/ai/receipt:
 *   post:
 *     summary: Read a receipt with AI and suggest the expense fields, with likely duplicate claims; stores nothing
 *     tags: [Staff]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [receipt]
 *             properties:
 *               receipt: { type: string, format: binary, description: 'JPG, PNG, WebP or PDF, at most 2 MB' }
 *               options: { type: string, description: 'JSON object: { categories: string[] }' }
 *     responses:
 *       200:
 *         description: '{ amount, currency, expense_date, category, description, duplicates[] }; counts as one AI request'
 *       400:
 *         description: Missing, oversized or unreadable file, or invalid options (VALIDATION_ERROR)
 *       403:
 *         description: Not allowed, plan without AI, or AI turned off by the organization
 *       409:
 *         description: AI requests for this billing period are used up (AI_QUOTA_EXHAUSTED, with retry_at)
 *       502:
 *         description: The AI answer could not be used (AI_OUTPUT_INVALID)
 *       503:
 *         description: AI paused or unavailable (AI_DISABLED, AI_SPEND_CAP, AI_UNAVAILABLE)
 */
router.post("/expenses/ai/receipt", denySuperAdminPersonalWorkforce, authorizePermission("submit_expenses"), require("../services/ai/document").singleFile("receipt"), require("../services/ai/document").documentRoute((input) => require("../services/ai/tasks/receipt").read(input), "Receipt read"));
router.get("/invoices", staffController.getInvoices);
router.post("/invoices", staffController.submitInvoice);
router.get("/project-invoices/completed-projects", staffController.getCompletedProjectsForInvoice);
router.get("/project-invoices", staffController.getProjectInvoices);
router.post("/project-invoices", staffController.submitProjectInvoice);
router.get("/kpis", staffController.getKpis);
router.get("/holidays", staffController.getHolidays);
router.get("/birthdays", staffController.getBirthdays);
router.get("/profile", staffController.getProfile);
router.put("/profile", upload.single("avatar"), staffController.updateProfile);
router.put("/location-sharing", staffController.updateLocationSharing);
router.post("/location", staffController.updateLiveLocation);
router.get("/location/reverse-geo", staffController.reverseGeoLocation);
router.post("/location/reverse-geo", staffController.reverseGeoLocation);

module.exports = router;

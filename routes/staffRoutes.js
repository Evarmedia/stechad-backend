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
router.get("/approvals/disputed", authorizePermission("approve_invoices"), staffController.getDisputedInvoices);
router.put("/approvals/:type/:request_id", authorizeApprovalAction, adminController.reviewWorkforceApproval);
router.get("/attendance", denySuperAdminPersonalWorkforce, staffController.getAttendance);
router.post("/attendance/clock-in", denySuperAdminPersonalWorkforce, staffController.clockIn);
router.post("/attendance/still-working", denySuperAdminPersonalWorkforce, staffController.stillWorking);
router.get("/attendance/:attendance_id/trail", denySuperAdminPersonalWorkforce, staffController.getAttendanceTrail);
router.get("/attendance/:attendance_id/map", denySuperAdminPersonalWorkforce, staffController.getAttendanceMap);
router.post("/attendance/clock-out", denySuperAdminPersonalWorkforce, staffController.clockOut);
// Improve with AI on the clock-out forms: gives the text back, saves nothing (services/ai/tasks/workSummary.js).
router.post("/attendance/ai/summary", denySuperAdminPersonalWorkforce, async (req, res) => {
  try { res.json({ success: true, data: await require("../services/ai/tasks/workSummary").improve({ organizationId: req.tenant?.organizationId, userId: req.identity.user_id, body: req.body }) }); }
  catch (error) {
    if (!error.status) console.error("Work summary improvement failed:", error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Your summary could not be improved. Try again.", code: error.code, retry_at: error.retry_at });
  }
});
// Work report email (8e): the Assistant's Confirm card sends these. Preview returns the PDF; send emails it.
const workReport = (action, label) => async (req, res) => {
  try {
    const organizationId = req.tenant?.organizationId;
    if (!organizationId) return res.status(409).json({ success: false, message: "Select an organization first.", code: "ORGANIZATION_REQUIRED" });
    const result = await require("../services/workReport")[action](req.user, req.body, organizationId);
    if (action === "send") return res.json({ success: true, message: `Your work report is sent to ${result.to}.`, data: result });
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${result.filename}"`, "Cache-Control": "no-store" }).send(result.file);
  } catch (error) {
    if (!error.status) console.error(`${label} failed:`, error.name, error.message);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "The work report could not be sent. Try again." });
  }
};
/**
 * @swagger
 * /staff/attendance/work-report/preview:
 *   post:
 *     summary: The work report PDF exactly as it would be sent; sends nothing and uses no AI
 *     tags: [Staff]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [report]
 *             properties:
 *               month: { type: string, example: "2026-11" }
 *               to_email: { type: string, description: "Send here instead of the line manager, who is then copied" }
 *               report: { type: object, properties: { overview: { type: string }, main_work: { type: array, items: { type: string } }, delivered: { type: array, items: { type: string } }, in_progress: { type: array, items: { type: string } } } }
 *     responses:
 *       200: { description: The PDF, content: { application/pdf: {} } }
 * /staff/attendance/work-report:
 *   post:
 *     summary: Email your own work report as a PDF to your line manager (or an address you give, the manager copied); you are copied. 5 a month.
 *     tags: [Staff]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Sent }
 *       409: { description: No work summaries that month, or no line manager and no address }
 *       429: { description: 5 reports already sent this month }
 */
router.post("/attendance/work-report/preview", denySuperAdminPersonalWorkforce, workReport("preview", "Work report preview"));
router.post("/attendance/work-report", denySuperAdminPersonalWorkforce, workReport("send", "Work report email"));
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

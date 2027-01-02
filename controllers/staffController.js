const { publicMessage } = require('../utils/http');
const { normalizeBirthday } = require("../utils/birthday");
const moment = require("moment");
const { Op } = require("sequelize");
const {
  User,
  Department,
  Attendance,
  LeaveRequest,
  ExpenseClaim,
  Holiday,
  Kpi,
  KpiAppraisal,
  Invoice,
  Project,
  ProjectManager,
  RolePermission,
} = require("../services/hrModels");
const { uploadToGCP, deleteFromGCP } = require("../middleware/upload");
const { getV4ReadSignedUrl } = require("../config/gcpStorage");
const { getWorkforceMoment } = require("../utils/attendanceScheduler");
const {
  buildLocationLabel,
  isGeoapifyConfigured,
  reverseGeocodeWithProviderResponse,
} = require("../utils/geoapify");
const { ROLE_INCLUDE, getRoleKey } = require("../utils/roleUtils");
const workforce = require("../services/workforceActions");
const respond = require("../utils/actionResponse");
const { asyncRoute, sendMap } = require("../utils/http");
const { addCheck } = require("../services/intervalAttendance");
const { titleCase, normalizeBrowserLocation, enrichBrowserLocation, formatLeave, formatKpi, notifyAdmins, getAttendanceData, getLeaveBalance } = workforce;

const formatBrowserLocation = (user) => {
  if (
    user.browser_latitude === null ||
    user.browser_latitude === undefined ||
    user.browser_longitude === null ||
    user.browser_longitude === undefined
  )
    return null;
  return {
    label: buildLocationLabel({
      city: user.browser_location_city,
      state: user.browser_location_state,
      country: user.browser_location_country,
    }),
    formattedAddress: user.browser_location_address || null,
    city: user.browser_location_city || null,
    state: user.browser_location_state || null,
    country: user.browser_location_country || null,
    countryCode: user.browser_location_country_code || null,
    updatedAt: user.browser_location_updated_at,
  };
};

const formatExpense = async (claim) => {
  let receiptUrl = null;
  if (claim.receipt_object_name) {
    try {
      receiptUrl = await getV4ReadSignedUrl(claim.receipt_object_name, 3600);
    } catch (error) {
      console.error("Failed to sign expense receipt URL:", error.message);
    }
  }

  return {
    id: claim.expense_claim_id,
    category: claim.category,
    amount: Number(claim.amount),
    currency: claim.currency,
    description: claim.description || "",
    date: claim.expense_date,
    status: titleCase(claim.status),
    feedback: claim.review_notes || "",
    receiptName: claim.receipt_original_name,
    receiptUrl,
    createdAt: claim.createdAt || claim.created_at,
  };
};

const formatInvoice = (invoice) => ({
  id: invoice.invoice_id,
  invoiceNumber: invoice.invoice_number,
  period: invoice.period,
  amount: Number(invoice.amount),
  currency: invoice.currency,
  notes: invoice.notes || "",
  type: invoice.invoice_type,
  status: titleCase(invoice.status),
  feedback: invoice.review_notes || "",
  createdAt: invoice.created_at,
});

const formatStaffProfile = async (user) => {
  const data = user.toJSON();
  delete data.password;
  delete data.reset_password_token;
  delete data.reset_password_expires;

  data.avatar_url = null;
  if (data.avatar_object_name) {
    try {
      data.avatar_url = await getV4ReadSignedUrl(
        data.avatar_object_name,
        7 * 24 * 60 * 60,
      );
    } catch (error) {
      console.warn("Failed to sign staff avatar URL:", error.message);
    }
  }

  return data;
};

const APPROVED_EXPENSE_STATUSES = ["approved", "receipt_verified", "paid"];
// Totals over all of a person's claims, one row per currency: amounts in different
// currencies are never added together. Most-used currency first.
const getExpenseTotals = async (userId) => {
  const rows = await ExpenseClaim.findAll({
    where: { user_id: userId },
    attributes: [
      "currency",
      [ExpenseClaim.sequelize.fn("COUNT", ExpenseClaim.sequelize.col("expense_claim_id")), "claims"],
      [ExpenseClaim.sequelize.fn("SUM", ExpenseClaim.sequelize.col("amount")), "amount"],
      [ExpenseClaim.sequelize.literal(`COALESCE(SUM(amount) FILTER (WHERE status IN (${APPROVED_EXPENSE_STATUSES.map((status) => `'${status}'`).join(", ")})), 0)`), "approved"],
    ],
    group: ["currency"],
    order: [[ExpenseClaim.sequelize.literal("claims"), "DESC"], ["currency", "ASC"]],
    raw: true,
  });
  return rows.map((row) => ({ currency: row.currency, claims: Number(row.claims), amount: Number(row.amount), approved: Number(row.approved) }));
};

// A person's own week and requests, on the staff and manager dashboards.
const personalWork = async (user) => {
  const monday = getWorkforceMoment().startOf("isoWeek"), own = { user_id: user.user_id };
  const [attendance, leaveRows, leaveThisWeek, expenseRows, holidays] = await Promise.all([
    getAttendanceData(user.user_id),
    LeaveRequest.findAll({ where: own, order: [["created_at", "DESC"]], limit: 5 }),
    LeaveRequest.findAll({ // may have been asked for long before the latest five
      where: { ...own, status: "approved", start_date: { [Op.lte]: monday.clone().add(6, "days").format("YYYY-MM-DD") }, end_date: { [Op.gte]: monday.format("YYYY-MM-DD") } },
    }),
    ExpenseClaim.findAll({ where: own, order: [["created_at", "DESC"]], limit: 5 }),
    Holiday.findAll({
      where: { date: { [Op.gte]: monday.format("YYYY-MM-DD") } }, // from Monday, for "This week"
      order: [["date", "ASC"]],
      limit: 10,
    }),
  ]);
  return {
    attendance: attendance.entries.slice(0, 7), // enough for the whole of this week
    attendanceSummary: attendance.summary,
    leave: [...leaveRows, ...leaveThisWeek.filter((each) => !leaveRows.some((row) => row.leave_request_id === each.leave_request_id))].map(formatLeave),
    expenses: await Promise.all(expenseRows.map(formatExpense)),
    holidays,
  };
};

const getDashboard = async (req, res) => {
  try {
    const roleKey = getRoleKey(req.user);
    const [
      own,
      invoiceRows,
      kpis,
      permissions,
      leaveBalance,
      expenseTotals,
    ] = await Promise.all([
      personalWork(req.user),
      Invoice.findAll({
        where: { submitted_by: req.user.user_id },
        order: [["created_at", "DESC"]],
        limit: 5,
      }),
      Kpi.findAll({
        where: {
          assigned_to_user_id: req.user.user_id,
          status: { [Op.ne]: "archived" },
        },
        include: [
          {
            model: KpiAppraisal,
            as: "appraisals",
            separate: true,
            order: [["created_at", "DESC"]],
          },
        ],
        order: [["created_at", "DESC"]],
      }),
      RolePermission.findAll({ order: [["name", "ASC"]] }),
      getLeaveBalance(req.user),
      getExpenseTotals(req.user.user_id),
    ]);
    const effective = await require("../utils/permissions").effectivePermissions(req.user);
    const scoredKpis = kpis
      .map((kpi) => kpi.appraisals?.[0]?.overall_score)
      .filter((score) => score !== undefined && score !== null)
      .map(Number);
    const kpiScore = scoredKpis.length
      ? Math.round(
          scoredKpis.reduce((sum, score) => sum + score, 0) / scoredKpis.length,
        )
      : null;

    return res.json({
      success: true,
      data: {
        summary: {
          attendance: `${own.attendanceSummary.attendanceRate}%`,
          leaveBalance: `${leaveBalance.remaining} days`,
          expenseTotals,
          kpiScore: kpiScore === null ? "Not scored" : `${kpiScore}%`,
        },
        ...own,
        leaveBalance,
        invoices: invoiceRows.map(formatInvoice),
        kpis: kpis.map(formatKpi),
        permissions: permissions.map((permission) => ({
          key: permission.permission_key,
          name: permission.name,
          allowed: effective.includes("*") || effective.includes(permission.permission_key),
        })),
        user: {
          id: req.user.user_id,
          name:
            `${req.user.first_name || ""} ${req.user.last_name || ""}`.trim() ||
            req.user.email,
          email: req.user.email,
          role: roleKey,
          roleName: req.user.role?.name || roleKey,
          locationSharingEnabled: req.user.location_sharing_enabled,
          locationPermissionStatus: req.user.location_permission_status,
          browserLocation:
            req.user.location_sharing_enabled &&
            req.user.location_permission_status === "granted"
              ? formatBrowserLocation(req.user)
              : null,
          today: getWorkforceMoment().format("YYYY-MM-DD"), // the attendance day
        },
      },
    });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load your dashboard",
        error: error.message,
      });
  }
};

const getApprovalQueue = respond((req) => workforce.approvalQueue(req.user), { failure: "Failed to load approval queue" });

const getDisputedInvoices = respond((req) => workforce.disputedInvoices(req.user), { failure: "Failed to load disputed invoices" });

const getAttendance = respond((req) => req.query.month === undefined ? workforce.attendance(req.user) : workforce.attendanceMonth(req.user, req.query.month), { failure: "Failed to load attendance" });

const clockIn = respond((req) => workforce.clockIn(req.user, req.body), { status: 201, message: "Clocked in successfully" });

const stillWorking = respond((req) => workforce.stillWorking(req.user, req.body), { message: "A new interval has started" });

const getAttendanceTrail = respond((req) => workforce.attendanceTrail(req.user.user_id, req.params.attendance_id), { failure: "Failed to load where you were" });
const getAttendanceMap = asyncRoute(async (req, res) => sendMap(res, await workforce.attendanceMap(req.user.user_id, req.params.attendance_id)));

const clockOut = respond((req) => workforce.clockOut(req.user, req.body), { message: "Clocked out successfully" });

const getLeaveRequests = respond((req) => workforce.leave(req.user), { failure: "Failed to load leave requests" });

const submitLeave = respond((req) => workforce.requestLeave(req.user, req.body), { status: 201, message: "Leave request submitted successfully", failure: "Failed to submit leave request" });

const getExpenses = async (req, res) => {
  try {
    const claims = await ExpenseClaim.findAll({
      where: { user_id: req.user.user_id },
      order: [["created_at", "DESC"]],
    });
    return res.json({
      success: true,
      data: await Promise.all(claims.map(formatExpense)),
    });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load expense claims",
        error: error.message,
      });
  }
};

const submitExpense = async (req, res) => {
  try {
    const {
      category,
      amount,
      currency = "USD",
      description,
      expense_date,
    } = req.body;
    if (!category || !amount || Number(amount) <= 0)
      return res
        .status(400)
        .json({
          success: false,
          message: "Expense category and a positive amount are required",
        });
    const uploaded = req.file && await uploadToGCP(
      req.file,
      req.user.user_id,
      "expense-receipts",
    );
    const claim = await ExpenseClaim.create({
      user_id: req.user.user_id,
      category,
      amount: Number(amount),
      currency: String(currency).toUpperCase(),
      description: description || null,
      expense_date: expense_date || moment().format("YYYY-MM-DD"),
      receipt_object_name: uploaded?.objectName,
      receipt_original_name: req.file?.originalname,
    });
    const requesterName =
      `${req.user.first_name || ""} ${req.user.last_name || ""}`.trim() ||
      req.user.email;
    await notifyAdmins({
      title: "New expense claim",
      message: `${requesterName} submitted a ${currency} ${Number(amount).toFixed(2)} expense claim.`,
      action_url: "/approvals",
      metadata: { type: "expense", id: claim.expense_claim_id },
    });
    return res
      .status(201)
      .json({
        success: true,
        message: "Expense claim submitted successfully",
        data: await formatExpense(claim),
      });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to submit expense claim",
        error: error.message,
      });
  }
};

const getInvoices = async (req, res) => {
  try {
    const invoices = await Invoice.findAll({
      where: { submitted_by: req.user.user_id },
      order: [["created_at", "DESC"]],
    });
    return res.json({ success: true, data: invoices.map(formatInvoice) });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load invoices",
        error: error.message,
      });
  }
};

const submitInvoice = async (req, res) => {
  try {
    const {
      period,
      amount,
      currency = "USD",
      notes,
      line_items = [],
    } = req.body;
    if (!period || !amount || Number(amount) <= 0)
      return res
        .status(400)
        .json({
          success: false,
          message: "Billing period and a positive amount are required",
        });
    const invoice = await Invoice.create({
      invoice_number: `INV-${moment().format("YYYYMMDD")}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      submitted_by: req.user.user_id,
      invoice_type: getRoleKey(req.user) === "talent" ? "talent" : "staff",
      period,
      amount: Number(amount),
      currency: String(currency).toUpperCase(),
      notes: notes || null,
      line_items: Array.isArray(line_items) ? line_items : [],
      status: "pending",
    });
    await notifyAdmins({
      title: "New invoice submitted",
      message: `${req.user.email} submitted invoice ${invoice.invoice_number}.`,
      action_url: "/approvals",
      metadata: { type: "invoice", id: invoice.invoice_id },
    });
    return res
      .status(201)
      .json({
        success: true,
        message: "Invoice submitted for review",
        data: formatInvoice(invoice),
      });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to submit invoice",
        error: error.message,
      });
  }
};

const getProjectInvoices = async (req, res) => {
  try {
    if (!await require('../utils/permissions').hasHRCapability(req.user, 'hr.project_manager', ['project_manager']))
      return res
        .status(403)
        .json({
          success: false,
          message:
            "Your role does not include project invoice summaries",
        });
    const manager = await ProjectManager.findOne({
      where: { user_id: req.user.user_id },
    });
    if (!manager)
      return res
        .status(404)
        .json({ success: false, message: "Your project profile was not found" });
    const [projects, invoices] = await Promise.all([
      Project.findAll({
        where: {
          project_managers_id: manager.project_managers_id,
          status: "completed",
        },
        order: [["created_at", "DESC"]],
      }),
      Invoice.findAll({
        where: { submitted_by: req.user.user_id, invoice_type: "project" },
        include: [
          {
            model: Project,
            as: "project",
            attributes: ["projects_id", "title", "status"],
          },
        ],
        order: [["created_at", "DESC"]],
      }),
    ]);
    return res.json({
      success: true,
      data: {
        projects: projects.map((project) => ({
          id: project.projects_id,
          title: project.title,
          status: project.status,
        })),
        invoices: invoices.map((invoice) => ({
          ...formatInvoice(invoice),
          project: invoice.project?.title || "Deleted project",
          projectId: invoice.project_id,
          client: invoice.client_name,
        })),
      },
    });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load project invoice summaries",
        error: error.message,
      });
  }
};

const getCompletedProjectsForInvoice = async (req, res) => {
  try {
    if (!await require('../utils/permissions').hasHRCapability(req.user, 'hr.project_manager', ['project_manager'])) {
      return res
        .status(403)
        .json({
          success: false,
          message:
            "Your role does not include billing for completed projects",
        });
    }

    const manager = await ProjectManager.findOne({
      where: { user_id: req.user.user_id },
    });
    if (!manager)
      return res
        .status(404)
        .json({ success: false, message: "Your project profile was not found" });

    const projects = await Project.findAll({
      where: {
        project_managers_id: manager.project_managers_id,
        status: "completed",
      },
      attributes: ["projects_id", "title", "status", "updated_at"],
      order: [["updated_at", "DESC"]],
    });

    return res.json({
      success: true,
      data: projects.map((project) => ({
        id: project.projects_id,
        title: project.title,
        status: project.status,
        completedAt: project.updated_at,
      })),
    });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load completed projects",
        error: error.message,
      });
  }
};

const submitProjectInvoice = async (req, res) => {
  try {
    if (!await require('../utils/permissions').hasHRCapability(req.user, 'hr.project_manager', ['project_manager']))
      return res
        .status(403)
        .json({
          success: false,
          message: "Your role does not include submitting project invoices",
        });
    const {
      project_id,
      client_name,
      period,
      amount,
      currency = "USD",
      notes,
      line_items = [],
    } = req.body;
    if (
      !project_id ||
      !client_name ||
      !period ||
      !amount ||
      Number(amount) <= 0
    )
      return res
        .status(400)
        .json({
          success: false,
          message:
            "Project, client, billing period, and a positive amount are required",
        });
    const manager = await ProjectManager.findOne({
      where: { user_id: req.user.user_id },
    });
    const project = manager
      ? await Project.findOne({
          where: {
            projects_id: project_id,
            project_managers_id: manager.project_managers_id,
          },
        })
      : null;
    if (!project)
      return res
        .status(404)
        .json({ success: false, message: "Assigned project not found" });
    if (project.status !== "completed")
      return res
        .status(409)
        .json({
          success: false,
          message:
            "Mark the project completed before submitting its invoice summary",
        });
    const invoice = await Invoice.create({
      invoice_number: `PRJ-${moment().format("YYYYMMDD")}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      submitted_by: req.user.user_id,
      project_id,
      invoice_type: "project",
      period,
      client_name,
      amount: Number(amount),
      currency: String(currency).toUpperCase(),
      notes: notes || null,
      line_items: Array.isArray(line_items) ? line_items : [],
      status: "pending",
    });
    await notifyAdmins({
      title: "New project invoice summary",
      message: `${req.user.email} submitted ${invoice.invoice_number} for ${project.title}.`,
      action_url: "/approvals",
      metadata: { type: "invoice", id: invoice.invoice_id, project_id },
    });
    return res
      .status(201)
      .json({
        success: true,
        message: "Project invoice summary submitted for approval",
        data: {
          ...formatInvoice(invoice),
          project: project.title,
          client: client_name,
        },
      });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to submit project invoice summary",
        error: error.message,
      });
  }
};

const getKpis = respond((req) => workforce.kpis(req.user), { failure: "Failed to load KPIs" });

const getHolidays = respond((req) => workforce.holidays({ all: req.query.all === "true" }), { failure: "Failed to load holidays" });

const getBirthdays = async (req, res) => {
  try {
    const users = await User.findAll({
      where: {
        is_active: true,
        date_of_birth: { [Op.ne]: null },
        "$role.role_key$": {
          [Op.notIn]: ["talent", "super_admin"],
        },
      },
      attributes: [
        "user_id",
        "first_name",
        "last_name",
        "date_of_birth",
        "role_id",
      ],
      include: [ROLE_INCLUDE],
    });
    const today = moment().startOf("day");
    const birthdays = users
      .map((user) => {
        const monthDay = normalizeBirthday(user.date_of_birth);
        const occurrence = (year) => {
          const [month, day] = monthDay.split("-").map(Number);
          const start = today.clone().year(year).month(month - 1).startOf("month");
          return start.date(Math.min(day, start.daysInMonth()));
        };
        let nextDate = occurrence(today.year());
        if (nextDate.isBefore(today)) nextDate = occurrence(today.year() + 1);
        return {
          id: user.user_id,
          name: `${user.first_name || ""} ${user.last_name || ""}`.trim(),
          date: monthDay,
          monthDay,
          daysAway: nextDate.diff(today, "days"),
        };
      })
      .filter((birthday) => birthday.daysAway <= 60)
      .sort((a, b) => a.daysAway - b.daysAway);
    return res.json({ success: true, data: birthdays });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load upcoming birthdays",
        error: error.message,
      });
  }
};

const getProfile = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.user_id, {
      include: [
        {
          model: Department,
          as: "department",
          attributes: ["department_id", "name", "code"],
        },
        {
          model: User,
          as: "reporting_manager",
          attributes: ["user_id", "first_name", "last_name", "email"],
        },
      ],
    });
    if (!user)
      return res
        .status(404)
        .json({ success: false, message: "Your profile was not found" });
    return res.json({ success: true, data: await formatStaffProfile(user) });
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to load your profile",
        error: error.message,
      });
  }
};

const updateProfile = async (req, res) => {
  try {
    if (req.body.date_of_birth !== undefined) {
      try { req.body.date_of_birth = normalizeBirthday(req.body.date_of_birth); }
      catch (error) { return res.status(400).json({ success: false, message: error.message }); }
    }
    const allowed = [
      "first_name",
      "last_name",
      "phone_number",
      "country",
      "city",
      "linkedin_url",
      "website_url",
      "current_assignment",
      "work_region",
      "date_of_birth",
    ];
    const updates = Object.fromEntries(
      allowed
        .filter((key) => req.body[key] !== undefined)
        .map((key) => [key, req.body[key]]),
    );
    if (updates.date_of_birth === "") updates.date_of_birth = null;
    const oldAvatarObjectName = req.user.avatar_object_name || null;

    if (req.file) {
      const { objectName } = await uploadToGCP(
        req.file,
        req.user.user_id,
        "profile-images",
      );
      updates.avatar_object_name = objectName;
    }

    const currentUser = await User.findByPk(req.user.user_id);
    await currentUser.update(updates);
    req.user = currentUser;

    if (
      req.file &&
      oldAvatarObjectName &&
      oldAvatarObjectName !== req.user.avatar_object_name
    ) {
      try {
        await deleteFromGCP(oldAvatarObjectName);
      } catch (error) {
        console.warn("Failed to delete previous staff avatar:", error.message);
      }
    }

    return getProfile(req, res);
  } catch (error) {
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to update your profile",
        error: error.message,
      });
  }
};

const reverseGeoLocation = async (req, res) => {
  try {
    const currentConsent = await User.findByPk(req.user.user_id);
    if (!currentConsent?.location_sharing_enabled || currentConsent.location_permission_status !== "granted") return res.status(403).json({ success: false, message: "Enable location sharing before resolving location" });
    const input = req.method === "GET" ? req.query : req.body;
    const normalizedLocation = normalizeBrowserLocation({
      latitude: input?.latitude ?? input?.lat,
      longitude: input?.longitude ?? input?.lon,
      accuracy: input?.accuracy,
    });
    if (normalizedLocation.error)
      return res
        .status(400)
        .json({ success: false, message: normalizedLocation.error });
    if (!normalizedLocation.value)
      return res
        .status(400)
        .json({
          success: false,
          message: "Latitude and longitude are required",
        });
    if (!isGeoapifyConfigured())
      return res
        .status(503)
        .json({
          success: false,
          message:
            "Reverse geocoding is unavailable. Configure GEOAPIFY_API_KEY and try again.",
        });

    const latitude = normalizedLocation.value.browser_latitude;
    const longitude = normalizedLocation.value.browser_longitude;
    const result = await reverseGeocodeWithProviderResponse(
      latitude,
      longitude,
    );
    if (!result?.address)
      return res
        .status(404)
        .json({
          success: false,
          message: "Geoapify did not find an address for these coordinates",
        });
    const latestConsent = await User.findByPk(req.user.user_id);
    if (!latestConsent?.location_sharing_enabled || latestConsent.location_consent_version !== currentConsent.location_consent_version) return res.status(403).json({ success: false, message: "Location consent changed; location was discarded" });
    const { address, providerResponse } = result;

    return res.json({
      success: true,
      message: "Location resolved successfully",
      data: {
        latitude,
        longitude,
        formattedAddress: address.browser_location_address,
        city: address.browser_location_city,
        state: address.browser_location_state,
        country: address.browser_location_country,
        countryCode: address.browser_location_country_code,
        provider: "Geoapify",
        providerResponse,
      },
    });
  } catch (error) {
    return res
      .status(502)
      .json({
        success: false,
        message: "Reverse geocoding provider request failed",
        error: error.message,
      });
  }
};

const updateLocationSharing = async (req, res) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== "boolean") return res.status(400).json({ success: false, message: "enabled must be a boolean" });
    const permissionStatus = req.body.permission_status || req.user.location_permission_status || "not_asked";
    if (!["not_asked", "granted", "denied", "unavailable"].includes(permissionStatus) || (enabled && permissionStatus !== "granted")) return res.status(400).json({ success: false, message: "Browser location permission must be granted before enabling location sharing" });
    const normalized = enabled ? normalizeBrowserLocation(req.body) : { value: null };
    if (normalized.error) return res.status(400).json({ success: false, message: normalized.error });
    const enriched = normalized.value ? await enrichBrowserLocation(req.user, normalized.value) : null;
    const user = await require("../config/database").transaction(async (transaction) => {
      const current = await User.findByPk(req.user.user_id, { transaction, lock: { level: transaction.LOCK.UPDATE, of: User } });
      const updates = { location_sharing_enabled: enabled, location_permission_status: permissionStatus, location_consent_version: current.location_consent_version + 1 };
      if (!enabled) {
        for (const key of Object.keys(User.rawAttributes).filter((key) => key.startsWith("browser_"))) updates[key] = null;
        await Attendance.update({ latitude: null, longitude: null, location_accuracy: null }, { where: { user_id: current.user_id }, transaction });
      } else if (enriched) Object.assign(updates, enriched);
      await current.update(updates, { transaction });
      return current;
    });
    return res.json({ success: true, message: enabled ? "Location sharing enabled" : "Location sharing disabled and stored locations cleared", data: { enabled, permissionStatus, browserLocation: enabled ? formatBrowserLocation(user) : null, user: await require("../modules/hr/identity").formatUserResponse(user) } });
  } catch (error) { return res.status(error.status || 500).json({ success: false, message: publicMessage(error) }); }
};

const updateLiveLocation = async (req, res) => {
  try {
    const snapshot = await User.findByPk(req.user.user_id);
    if (!snapshot.location_sharing_enabled || snapshot.location_permission_status !== "granted") return res.status(403).json({ success: false, message: "Enable location sharing before sending a location" });
    const normalized = normalizeBrowserLocation(req.body);
    if (normalized.error || !normalized.value) return res.status(400).json({ success: false, message: normalized.error || "Latitude and longitude are required" });
    const enriched = await enrichBrowserLocation(snapshot, normalized.value);
    await require("../config/database").transaction(async (transaction) => {
      const user = await User.findByPk(req.user.user_id, { transaction, lock: { level: transaction.LOCK.UPDATE, of: User } });
      if (!user.location_sharing_enabled || user.location_permission_status !== "granted" || user.location_consent_version !== snapshot.location_consent_version) throw Object.assign(new Error("Location consent changed; location was not saved"), { status: 403 });
      const entry = await Attendance.findOne({ where: { user_id: user.user_id, work_date: getWorkforceMoment().format("YYYY-MM-DD"), clock_out: null, status: { [Op.notIn]: ["absent", "cancelled"] } }, transaction, lock: transaction.LOCK.UPDATE });
      const now = new Date();
      if (!entry || (entry.sessions && new Date(entry.auto_clock_out_at) <= now)) throw Object.assign(new Error("Location is only captured during an active work session"), { status: 409 });
      if (entry.sessions) await addCheck(entry, now, normalized.value, transaction);
      else await entry.update({ latitude: normalized.value.browser_latitude, longitude: normalized.value.browser_longitude, location_accuracy: normalized.value.browser_location_accuracy }, { transaction });
      await user.update(enriched, { transaction });
    });
    return res.json({ success: true, message: "Live work location updated" });
  } catch (error) { return res.status(error.status || 500).json({ success: false, message: publicMessage(error) }); }
};

module.exports = {
  personalWork,
  getDashboard,
  getApprovalQueue,
  getDisputedInvoices,
  getAttendance,
  clockIn,
  stillWorking,
  getAttendanceTrail,
  getAttendanceMap,
  clockOut,
  getLeaveRequests,
  submitLeave,
  getExpenses,
  submitExpense,
  getInvoices,
  submitInvoice,
  getProjectInvoices,
  getCompletedProjectsForInvoice,
  submitProjectInvoice,
  getKpis,
  getHolidays,
  getBirthdays,
  getProfile,
  updateProfile,
  updateLocationSharing,
  updateLiveLocation,
  reverseGeoLocation,
};

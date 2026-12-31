const { normalizeBirthday } = require("../utils/birthday");
const {
  User,
  Talent,
  ProjectManager,
  Job,
  Application,
  Project,
} = require("../services/hrModels");
const { uploadToGCP, deleteFromGCP } = require("../middleware/upload");
const { getV4ReadSignedUrl } = require("../config/gcpStorage");
const { formatUserResponse } = require("../modules/hr/identity");
const { Op } = require("sequelize");
const { ifInPlan, applicationFigures, upcomingInterviews, runningProjects } = require("../services/dashboards");
const { personalWork } = require("./staffController");
const { hasHRCapability } = require("../utils/permissions");
const { getWorkforceMoment } = require("../utils/attendanceScheduler");

// A manager's dashboard: their jobs, applicants, interviews and projects, then their own week and requests.
// `recruitment` and `projects` are null when the plan or the role leaves them out.
const getDashboard = async (req, res) => {
  try {
    const { user_id } = req.user;
    const projectManager = await ProjectManager.findOne({ where: { user_id } });
    if (!projectManager) return res.status(404).json({ success: false, message: "Your project profile was not found" });
    const { project_managers_id } = projectManager;
    const [canRecruit, canManage] = await Promise.all(["hr.recruitment", "hr.projects.manage_assigned"].map((key) => hasHRCapability(req.user, key, ["project_manager"])));

    const recruitment = async () => {
      const jobs = await Job.findAll({ where: { posted_by: user_id }, attributes: ["jobs_id", "title", "status", "posted_at", "created_at"], order: [["created_at", "DESC"]] });
      const mine = { job_id: jobs.map((job) => job.jobs_id) }, shown = jobs.slice(0, 5);
      const [figures, perJob, latest, interviews] = await Promise.all([
        applicationFigures(mine, "week", 8),
        Application.count({ where: { job_id: shown.map((job) => job.jobs_id) }, group: ["job_id"] }),
        Application.findAll({ where: mine, order: [["created_at", "DESC"]], limit: 5, include: [{ model: Talent, as: "applicant", include: [{ model: User, paranoid: false, as: "user", attributes: ["first_name", "last_name"] }] }] }),
        upcomingInterviews({ interviewer_id: project_managers_id }),
      ]);
      const nameOf = ({ applicant, talent_name }) => `${applicant?.user?.first_name || ""} ${applicant?.user?.last_name || ""}`.trim() || talent_name || "Unnamed applicant";
      return {
        applications: { ...figures, latest: latest.map((row) => ({ id: row.applications_id, name: nameOf(row), job_title: row.job_title, status: row.status, at: row.created_at })) },
        interviews,
        jobs: { active: jobs.filter((job) => job.status === "active").length, list: shown.map((job) => ({ id: job.jobs_id, title: job.title, status: job.status, posted_at: job.posted_at || job.created_at, applications: Number(perJob.find((row) => row.job_id === job.jobs_id)?.count || 0) })) },
      };
    };
    const [recruiting, projects, own] = await Promise.all([
      canRecruit ? ifInPlan(recruitment()) : null,
      canManage ? ifInPlan(Project.findAll({ where: { project_managers_id } }).then(runningProjects)) : null,
      personalWork(req.user),
    ]);
    res.json({ success: true, data: { user: { name: `${req.user.first_name || ""} ${req.user.last_name || ""}`.trim() || req.user.email, today: getWorkforceMoment().format("YYYY-MM-DD") }, recruitment: recruiting, projects, ...own } });
  } catch (error) {
    console.error("Failed to get dashboard data:", error);
    res.status(500).json({ success: false, message: "Failed to get dashboard data", error: error.message });
  }
};

// Update project manager profile
const updateProfile = async (req, res) => {
  try {
    if (req.body.date_of_birth !== undefined) {
      try { req.body.date_of_birth = normalizeBirthday(req.body.date_of_birth); }
      catch (error) { return res.status(400).json({ success: false, message: error.message }); }
    }
    const projectManager = await ProjectManager.findOne({
      where: { user_id: req.user.user_id },
      include: [
        {
          model: User,
          as: "user",
          // attributes: {
          //   exclude: [
          //     "password",
          //     "reset_password_token",
          //     "reset_password_expires",
          //   ],
          // },
        },
      ],
    });

    if (!projectManager) {
      return res.status(404).json({
        success: false,
        message: "Your project profile was not found",
      });
    }

    const allowedProjectManagerUpdates = [
      "company",
      "company_size", // not supported in DB yet
      "industry", // not supported in DB yet
      "bio",
    ];
    
    const allowedUserUpdates = [
      "date_of_birth",
      "first_name",
      "last_name",
      "phone_number",
      "city",
      "country",
      "website_url",
      "linkedin_url",
      // avatar_object_name is set only by upload below
    ];

    const pmUpdates = {};
    allowedProjectManagerUpdates.forEach((field) => {
      if (req.body[field] !== undefined) pmUpdates[field] = req.body[field];
    });

    const userUpdates = {};
    allowedUserUpdates.forEach((field) => {
      if (req.body[field] !== undefined) userUpdates[field] = req.body[field];
    });

    // keep old avatar so we can delete after successful update
    const oldAvatarObjectName = projectManager.user?.avatar_object_name || null;

    // handle avatar upload if present (route should use upload.single('avatar'))
    let newAvatarObjectName = null;
    if (req.file) {
      const { objectName } = await uploadToGCP(
        req.file,
        req.user.user_id,
        "profile-images",
      );
      newAvatarObjectName = objectName;
      userUpdates.avatar_object_name = objectName; // store ONLY the GCS path
    }

    // persist changes
    if (Object.keys(pmUpdates).length) await projectManager.update(pmUpdates);
    if (Object.keys(userUpdates).length)
      await projectManager.user.update(userUpdates);

    // delete old avatar only after DB points to the new one
    if (
      req.file &&
      oldAvatarObjectName &&
      oldAvatarObjectName !== newAvatarObjectName
    ) {
      try {
        await deleteFromGCP(oldAvatarObjectName);
      } catch (e) {
        console.warn("Failed to delete old PM avatar:", e?.message || e);
      }
    }

    // re-fetch and return a fresh signed URL
    const fresh = await ProjectManager.findOne({
      where: { user_id: req.user.user_id },
      include: [
        {
          model: User,
          as: "user",
        },
      ],
    });

    // Get full user with all associations
    const userWithAssociations = await User.findByPk(req.user.user_id, {
      include: [{ model: ProjectManager, as: "project_manager" }],
    });

    // Format user response with signed URLs
    const formattedUser = await formatUserResponse(userWithAssociations);

    // Generate tokens
    // const { token, refreshToken } = generateTokens({
    //   user_id: req.user.user_id,
    //   role: userWithAssociations.role,
    // });

    res.json({
      success: true,
      message: "Profile updated successfully",
      data: {
        user: formattedUser,
        // token,
        // refreshToken,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Profile update failed",
      error: error.message,
    });
  }
};

// Create new job posting
const createJob = async (req, res) => {
  try {
    const {
      title,
      company,
      location,
      description,
      employment_type,
      salary,
      duration,
      openings,
      experience_level,
      skills_required,
      requirements,
      responsibilities,
      deadline,
    } = req.body;
    const show_on_talent_page = await require("../services/jobPublishing").publicFlag(req.user, req.body.show_on_talent_page);

    const job = await Job.create({
      posted_by: req.user.user_id,
      title,
      company,
      location,
      description,
      employment_type,
      salary,
      duration: duration || null,
      openings: openings || undefined, // empty falls back to the column default of 1
      experience_level: experience_level || null,
      skills_required,
      requirements,
      responsibilities,
      deadline,
      show_on_talent_page,
      status: "active",
    });

    res.status(201).json({
      success: true,
      message: "Job created successfully",
      data: job,
    });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : "Job creation failed",
      code: error.code,
    });
  }
};

// Get specific project manager's job postings
const getJobs = async (req, res) => {
  try {
    const { page = 1, limit = 10, status } = req.query;
    const offset = (page - 1) * limit;

    const where = { posted_by: req.user.user_id };
    if (status) {
      where.status = status;
    }

    const jobs = await Job.findAndCountAll({
      where,
      limit: parseInt(limit),
      offset: parseInt(offset),
      order: [["created_at", "DESC"]],
    });

    res.json({
      success: true,
      data: {
        jobs: jobs.rows,
        pagination: {
          currentPage: parseInt(page),
          totalPages: Math.ceil(jobs.count / limit),
          totalItems: jobs.count,
          itemsPerPage: parseInt(limit),
        },
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Failed to get jobs",
      error: error.message,
    });
  }
};

// Get project manager's projects - list
const getPmProjects = async (req, res) => {
  try {
    const { page, limit, status } = req.query;

    // 1) Get PM profile
    const pm = await ProjectManager.findOne({
      where: { user_id: req.user.user_id },
    });

    if (!pm) {
      return res.status(404).json({
        success: false,
        message: "Your project profile was not found",
      });
    }

    // 2) Build WHERE on Project (THIS is the real fix)
    const where = {
      [Op.or]: [
        { project_managers_id: pm.project_managers_id }, // PM-owned
        { project_managers_id: null },                   // unassigned
      ],
    };

    if (status) where.status = status;

    const pagination = {
      limit: limit ? parseInt(limit) : undefined,
      offset: page && limit ? (parseInt(page) - 1) * parseInt(limit) : undefined,
    };

    const projects = await Project.findAndCountAll({
      where, // ✅ filter applied to Project rows (no leakage)
      include: [
        {
          model: ProjectManager,
          as: "project_manager",
          required: false,
          include: [{ model: User, paranoid: false, as: "user" }],
        },
        {
          model: Talent,
          as: "talents",
          through: { attributes: [] },
          required: false,
          include: [
            {
              model: User, paranoid: false,
              as: "user",
              attributes: ["first_name", "last_name"],
            },
          ],
        },
      ],
      ...pagination,
      order: [["created_at", "DESC"]],
      distinct: true,
    });

    // (Optional) flag unassigned projects for the frontend
    const rows = projects.rows.map((p) => ({
      ...p.toJSON(),
      is_unassigned: p.project_managers_id === null,
    }));

    return res.json({
      success: true,
      data: {
        projects: rows,
        pagination: {
          currentPage: page ? parseInt(page) : undefined,
          totalPages: limit ? Math.ceil(projects.count / parseInt(limit)) : undefined,
          totalItems: projects.count,
          itemsPerPage: limit ? parseInt(limit) : undefined,
        },
      },
    });
  } catch (error) {
    console.error("Failed to get projects:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to get projects",
      error: error.message,
    });
  }
};


module.exports = {
  getDashboard,
  updateProfile,
  createJob,
  getJobs,
  getPmProjects,
};

const { Application, Job, User, Talent, ProjectManager } = require('../services/hrModels');
const { Op } = require('sequelize');
const { createNotification } = require('../utils/notificationUtil');
const { getV4ReadSignedUrl } = require("../config/gcpStorage");
const SIGNED_URL_TTL_SECONDS = 3600;

// Get all applications with filtering and pagination - list
const getApplications = async (req, res) => {
  try {
    const { page, limit, status, job_id, talent_id } = req.query;

    let where = {};
    if (status) where.status = status;
    if (job_id) where.job_id = job_id;
    if (talent_id) where.talent_id = talent_id;

    const pagination = {
      limit: limit ? parseInt(limit) : undefined,
      offset:
        page && limit ? (parseInt(page) - 1) * parseInt(limit) : undefined,
    };

    const applications = await Application.findAndCountAll({
      where: Object.keys(where).length ? where : undefined,

      include: [
        // 🔹 Job + poster
        {
          model: Job,
          as: "job",
          attributes: ["title", "company", "location"],
          include: [
            {
              model: User, paranoid: false,
              as: "poster",
              attributes: ["first_name", "last_name"],
            },
          ],
        },

        // 🔧 FIX: applicant is Talent, NOT User
        {
          model: Talent,
          as: "applicant",
          include: [
            {
              model: User, paranoid: false,
              as: "user",
              attributes: ["first_name", "last_name", "email"],
            },
          ],
        },
      ],

      ...pagination,
      order: [["applied_at", "DESC"]],
      distinct: true,
    });

    // 🔹 Attach cv_url (same logic, adjusted path)
    const applicationsWithCv = await Promise.all(
      applications.rows.map(async (app) => {
        const data = app.toJSON();

        const talent = data?.applicant;
        if (talent?.cv_object_name) {
          try {
            talent.cv_url = await getV4ReadSignedUrl(
              talent.cv_object_name,
              SIGNED_URL_TTL_SECONDS
            );
          } catch (err) {
            talent.cv_url = null;
          }
        } else if (talent) {
          talent.cv_url = null;
        }

        return data;
      })
    );

    return res.json({
      success: true,
      data: {
        applications: applicationsWithCv,
        pagination: {
          currentPage: page ? parseInt(page) : undefined,
          totalPages: limit
            ? Math.ceil(applications.count / parseInt(limit))
            : undefined,
          totalItems: applications.count,
          itemsPerPage: limit ? parseInt(limit) : undefined,
        },
      },
    });
  } catch (error) {
    console.error("Failed to get applications:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to get applications",
      error: error.message,
    });
  }
};

// Get application by ID
const getApplicationById = async (req, res) => {
  try {
    const { applications_id } = req.params;

    const application = await Application.findOne({
      where: { applications_id },
      include: [
        {
          model: Job,
          as: 'job',
          attributes: ['title', 'company', 'location'],
          include: [{
            model: User, paranoid: false,
            as: 'poster',
            attributes: ['first_name', 'last_name', 'email'],
          }]
        },
        {
          model: Talent,
          as: 'applicant',
          include: [{
            model: User, paranoid: false,
            as: 'user',
            attributes: ['first_name', 'last_name', 'email']
          }]
        }
      ]
    });

    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'Application not found'
      });
    }

    const role = require('../utils/roleUtils').getRoleKey(req.user);
    if (!await require('../utils/permissions').hasHRCapability(req.user, 'hr.recruitment', ['admin', 'super_admin', 'project_manager']) && application.applicant?.user_id !== req.user.user_id) {
      return res.status(403).json({ success: false, message: 'Access denied to this application' });
    }

    res.json({
      success: true,
      data: application
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to get application details',
      error: error.message
    });
  }
};

// Update application status
const updateApplicationStatus = async (req, res) => {
  try {
    const { applications_id } = req.params;
    const { status, feedback } = req.body;

    if (
      status &&
      !["pending", "shortlisted", "reviewed", "accepted", "rejected"].includes(
        status.toLowerCase()
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid status value",
      });
    }

    const application = await Application.findOne({
      where: { applications_id },

      include: [
        {
          model: Job,
          as: "job",
          include: [
            {
              model: User,
              as: "poster",
            },
          ],
        },

        // 🔧 FIX: applicant is Talent, not User
        {
          model: Talent,
          as: "applicant",
          include: [
            {
              model: User,
              as: "user",
            },
          ],
        },
      ],
    });

    if (!application) {
      return res.status(404).json({
        success: false,
        message: "Application not found",
      });
    }

    const oldStatus = application.status;

    await application.update({
      status: status.toLowerCase(),
      feedback,
      reviewed_at: new Date(),
      reviewed_by: req.user.user_id,
    });

    /* ===============================
       🔔 CREATE NOTIFICATION
       =============================== */
    if (oldStatus !== status) {
      const applicantUserId = application.applicant?.user?.user_id;

      if (applicantUserId) {
        await createNotification({
          user_id: applicantUserId, // 🔧 FIX: correct recipient
          title: "Application Status Updated",
          message: `Your application for "${application.job.title}" has been ${status}`,
          type:
            status === "accepted"
              ? "success"
              : status === "rejected"
              ? "warning"
              : "info",
          action_url: `/applications/${applications_id}`,
          metadata: {
            application_id: applications_id,
            job_id: application.job_id,
            old_status: oldStatus,
            new_status: status,
          },
        });
      }
    }

    return res.json({
      success: true,
      message: "Application status updated successfully",
      data: {
        applications_id: application.applications_id,
        job_title: application.job.title, // 🔧 FIXED
        status: application.status,
        reviewed_by: application.reviewed_by,
        feedback: application.feedback,
      },
    });
  } catch (error) {
    console.error("Failed to update application status:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update application status",
      error: error.message,
    });
  }
};

// Get application statistics
const getApplicationStats = async (req, res) => {
  try {
    const totalApplications = await Application.count();
    const pendingApplications = await Application.count({
      where: { status: "pending" },
    });
    const reviewedApplications = await Application.count({
      where: { status: "reviewed" },
    });
    const acceptedApplications = await Application.count({
      where: { status: "accepted" },
    });
    const rejectedApplications = await Application.count({
      where: { status: "rejected" },
    });

    // Get applications by status
    const statusStats = await Application.findAll({
      attributes: [
        "status",
        [
          Application.sequelize.fn(
            "COUNT",
            Application.sequelize.col("status")
          ),
          "count",
        ],
      ],
      group: ["status"],
      raw: true,
    });

    // Get recent applications
    const recentApplications = await Application.findAll({
      limit: 10,
      order: [["applied_at", "DESC"]],
      include: [
        {
          model: Job,
          as: "job",
          attributes: ["title"],
        },
        {
          // 🔧 FIX: applicant is Talent, not User
          model: Talent,
          as: "applicant",
          attributes: ["talent_id"], // keep light
          include: [
            {
              model: User, paranoid: false,
              as: "user",
              attributes: ["first_name", "last_name"],
            },
          ],
        },
      ],
    });

    res.json({
      success: true,
      data: {
        overview: {
          totalApplications,
          pendingApplications,
          reviewedApplications,
          acceptedApplications,
          rejectededApplications: rejectedApplications,
        },
        statusStats,
        recentApplications,
      },
    });
  } catch (error) {
    console.error("Failed to get application statistics:", error);

    res.status(500).json({
      success: false,
      message: "Failed to get application statistics",
      error: error.message,
    });
  }
};


// Delete application (admin only)
const deleteApplication = async (req, res) => {
  try {
    const { applications_id } = req.params;

    const application = await Application.findByPk(applications_id);
    if (!application) {
      return res.status(404).json({
        success: false,
        message: 'Application not found'
      });
    }

    await application.destroy();

    res.json({
      success: true,
      message: 'Application deleted successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to delete application',
      error: error.message
    });
  }
};

module.exports = {
  getApplications,
  getApplicationById,
  updateApplicationStatus,
  getApplicationStats,
  deleteApplication
};

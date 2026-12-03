const { getV4ReadSignedUrl } = require('../../config/gcpStorage');
// Optionally control TTL via env (days). Default: 7 days
const SIGNED_URL_TTL_SECONDS =
  Number(process.env.GCS_SIGNED_URL_TTL_SECONDS) ||
  Number(process.env.GCS_SIGNED_URL_TTL_DAYS || 7) * 24 * 3600;

const associationToPlainObject = (association) => (
  association && typeof association.toJSON === "function"
    ? association.toJSON()
    : { ...association }
);

// Helper function to format user response with signed URLs
const formatUserResponse = async (user) => {
  const data = typeof user.toJSON === "function" ? user.toJSON() : { ...user };
  if (data.role && typeof data.role === "object") { data.role_details = data.role; data.role = data.role.role_key; }
  delete data.password; delete data.reset_password_token; delete data.reset_password_expires;
  if (data.admin) data.admin.is_super_admin = data.role === "super_admin";

  data.effective_permissions = await require("../../utils/permissions").effectivePermissions(user);
  if (user.password !== undefined) data.has_password = Boolean(user.password);

  // Add avatar URL if exists
  if (data.avatar_object_name) {
    try {
      data.avatar_url = await getV4ReadSignedUrl(
        data.avatar_object_name,
        SIGNED_URL_TTL_SECONDS
      );
    } catch (e) {
      data.avatar_url = null;
    }
  }

  // Add Talent CV URL if exists
  if (data.talent) {
    data.talent = associationToPlainObject(data.talent);
    if (data.talent.cv_object_name) {
      try {
        data.talent.cv_url = await getV4ReadSignedUrl(
          data.talent.cv_object_name,
          SIGNED_URL_TTL_SECONDS
        );
      } catch (e) {
        data.talent.cv_url = null;
      }
    } else {
      data.talent.cv_url = null;
    }
  }

  // Add ProjectManager docs URL if exists (future use)
  if (data.project_manager) {
    data.project_manager = associationToPlainObject(data.project_manager);
  }

  return data;
};


module.exports = { formatUserResponse };

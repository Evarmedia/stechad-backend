const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const { birthdayAttribute } = require("../utils/birthday");
const bcrypt = require('bcryptjs');
const Role = require("./Role");
const { emailAttribute } = require("../utils/email");

class User extends Model {}

User.init(
  {
    user_id: {
      type: DataTypes.UUID,
      primaryKey: true,
      defaultValue: DataTypes.UUIDV4,
    },
    email: emailAttribute(DataTypes, "email", {
      allowNull: false,
      unique: true,
    }),
    password: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    role_id: {
      type: DataTypes.UUID,
      allowNull: true,
      references: { model: Role, key: "role_id" },
    },
    first_name: {
      type: DataTypes.TEXT,
    },
    last_name: {
      type: DataTypes.TEXT,
    },
    phone_number: {
      type: DataTypes.TEXT,
    },
    deleted_at: { type: DataTypes.DATE, allowNull: true },
    deleted_by_user_id: { type: DataTypes.UUID, allowNull: true },
    purge_after: { type: DataTypes.DATE, allowNull: true },
    purged_at: { type: DataTypes.DATE, allowNull: true },
    session_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    auto_clock_out_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    auto_clock_out_time: { type: DataTypes.TIME, allowNull: true },
    notification_sound_enabled: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: null },
    reporting_manager_mode: { type: DataTypes.STRING, allowNull: false, defaultValue: "department", validate: { isIn: [["department", "override"]] } },
    employee_id: {
      type: DataTypes.STRING,
      allowNull: true,
      unique: true,
    },
    department_id: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    job_title: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    reports_to_user_id: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    employment_type: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: "full_time",
    },
    hire_date: {
      type: DataTypes.DATEONLY,
      allowNull: true,
    },
    date_of_birth: birthdayAttribute(DataTypes),
    leave_allowance_days: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 20,
    },
    workforce_permissions: {
      type: DataTypes.ARRAY(DataTypes.TEXT),
      allowNull: false,
      defaultValue: [],
    },
    location_consent_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    terms_version: { type: DataTypes.INTEGER, allowNull: true },
    terms_accepted_at: { type: DataTypes.DATE, allowNull: true },
    // Company name from business sign-up, until the organization is created after verification.
    pending_organization_name: { type: DataTypes.STRING(200), allowNull: true },
    location_sharing_enabled: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
    location_permission_status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: "not_asked",
      validate: { isIn: [["not_asked", "granted", "denied", "unavailable"]] },
    },
    browser_latitude: {
      type: DataTypes.DECIMAL(10, 7),
      allowNull: true,
    },
    browser_longitude: {
      type: DataTypes.DECIMAL(10, 7),
      allowNull: true,
    },
    browser_location_accuracy: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: true,
    },
    browser_location_updated_at: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    browser_location_address: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    browser_location_city: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    browser_location_state: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    browser_location_country: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    browser_location_country_code: {
      type: DataTypes.STRING(2),
      allowNull: true,
    },
    current_assignment: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    work_region: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    is_verified: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    is_active: {
      type: DataTypes.BOOLEAN,
      defaultValue: true,
    },
    avatar_object_name: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    country: {
      type: DataTypes.TEXT,
    },
    city: {
      type: DataTypes.TEXT,
    },
    linkedin_url: {
      type: DataTypes.TEXT
    },
    website_url: {
      type: DataTypes.TEXT,
    },
    last_login: {
      type: DataTypes.DATE,
    },
    reset_password_token: {
      type: DataTypes.TEXT,
    },
    reset_password_expires: {
      type: DataTypes.DATE,
    },
    referral_code: {
      type: DataTypes.STRING(10),
      unique: true,
    },
    referred_by: {
      type: DataTypes.UUID,
      references: {
        model: 'users',
        key: 'user_id',
      },
    },
    created_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    updated_at: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
  },
  {
    sequelize,
    modelName: "User",
    tableName: "users",
    paranoid: true,
    deletedAt: "deleted_at",
    timestamps: true, // Sequelize will now handle the timestamps automatically
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    defaultScope: {
      attributes: {
        exclude: ["password", "reset_password_token", "reset_password_expires"],
      },
      include: [{ model: Role, as: "role", attributes: ["role_id", "role_key", "name", "description", "is_system", "permission_keys", "permissions_managed", "product_key", "template_key", "template_version"], required: false }],
    },
    indexes: [{ name: "users_role_id", fields: ["role_id"] }],
  }
);

// The optional legacy Role join must not participate in row locks: PostgreSQL
// cannot lock the nullable side of an outer join. Identity writers lock User.
User.beforeFind((options) => {
  if (options.lock && (options.lock === true || typeof options.lock === 'string')) options.lock = { level: options.lock === true ? 'UPDATE' : options.lock, of: User };
});

// Hash password before saving
User.beforeCreate(async (user) => {
  if (user.password) {
    user.password = await bcrypt.hash(user.password, 12);
  }
  // Generate unique referral code
  if (!user.referral_code) {
    user.referral_code = generateReferralCode();
  }
});

User.beforeUpdate(async (user) => {
  if (user.changed("is_active") && !user.is_active && !user.changed("session_version")) user.session_version = (user.session_version || 0) + 1;
  if (user.changed('password')) {
    if (!user.changed('session_version')) user.session_version = (user.session_version || 0) + 1;
    if (user.password) user.password = await bcrypt.hash(user.password, 12); // null removes the password
  }
});

// Instance methods
// Legacy global-role hooks. With product access enforced, HRProfile owns the
// equivalent role hooks and the legacy users.role_id column is never written.
User.beforeSave(async (user, options) => {
  if (process.env.PRODUCT_ACCESS_ENFORCED === 'true') return;
  if (user.isNewRecord || user.changed("role_id") || user.changed("auto_clock_out_enabled") || user.changed("auto_clock_out_time")) {
    const role = await Role.findByPk(user.role_id, { transaction: options.transaction });
    if (require("../utils/personalWorkforce").isSuperAdmin(role?.role_key)) {
      user.auto_clock_out_enabled = false;
      user.auto_clock_out_time = null;
    }
  }
});
User.beforeBulkUpdate((options) => {
  if (options.attributes.role_id) options.individualHooks = true;
});
User.afterUpdate(async (user, options) => {
  if (process.env.PRODUCT_ACCESS_ENFORCED === 'true' || !user.changed("role_id")) return;
  const role = await Role.findByPk(user.role_id, { transaction: options.transaction });
  if (require("../utils/personalWorkforce").isSuperAdmin(role?.role_key)) await require("../utils/personalWorkforce").cancelSuperAdminAttendance(user.user_id, options.transaction);
});

User.prototype.comparePassword = async function(candidatePassword) {
  if (typeof candidatePassword !== "string" || !this.password) return false;
  return await bcrypt.compare(candidatePassword, this.password);
};

User.prototype.toJSON = function() {
  const user = this.get({ plain: true });
  if (user.role && typeof user.role === "object") {
    user.role_details = user.role;
    user.role = user.role.role_key;
  }
  delete user.password;
  delete user.reset_password_token;
  delete user.reset_password_expires;
  return user;
};

// Generate unique referral code
const generateReferralCode = () => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  for (let i = 0; i < 8; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
};

module.exports = User;

const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const { birthdayAttribute } = require("../utils/birthday");
const User = require("./User");

class Talent extends Model {}

Talent.init(
  {
    talent_id: {
      type: DataTypes.UUID,
      primaryKey: true,
      defaultValue: DataTypes.UUIDV4,
    },
    user_id: {
      type: DataTypes.UUID,
      allowNull: false,
      unique: true,
    },
    date_of_birth: birthdayAttribute(DataTypes),
    open_to_nearby_cities: {
      type: DataTypes.BOOLEAN,
    },
    languages: {
      type: DataTypes.ARRAY(DataTypes.TEXT),
      defaultValue: [],
    },
    language_proficiency: {
      type: DataTypes.ENUM("basic", "conversational", "fluent", "native"),
    },
    has_drivers_license: {
      type: DataTypes.BOOLEAN,
    },
    has_car: {
      type: DataTypes.BOOLEAN,
    },
    is_native: {
      type: DataTypes.BOOLEAN,
    },
    work_authorized: {
      type: DataTypes.BOOLEAN,
    },
    specialization: {
      type: DataTypes.ARRAY(DataTypes.TEXT),
      defaultValue: [],
    },
    skill_level: {
      type: DataTypes.ENUM("beginner", "intermediate", "advanced", "expert"), //Change these
    },
    years_of_experience: {
      type: DataTypes.FLOAT,
    },
    certifications: {
      type: DataTypes.ARRAY(DataTypes.TEXT),
      defaultValue: [],
    },
    project_types: {
      type: DataTypes.ARRAY(DataTypes.TEXT),
      defaultValue: [],
    },
    open_to_training: {
      type: DataTypes.BOOLEAN,
    },
    is_freelancer: {
      type: DataTypes.BOOLEAN,
    },
    follows_linkedin: {
      type: DataTypes.BOOLEAN,
    },
    referee_info: {
      type: DataTypes.TEXT,
    },
    newsletter: {
      type: DataTypes.BOOLEAN,
    },
    special_preferences: {
      type: DataTypes.TEXT,
    },
    remark: {
      type: DataTypes.TEXT,
    },
    cv_object_name: {
      type: DataTypes.TEXT,
    },
    is_vetted: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    vetted_by: {
      type: DataTypes.UUID,
      references: {
        model: User,
        key: "user_id",
      },
    },
    vetted_at: {
      type: DataTypes.DATE,
    },
    availability: {
      type: DataTypes.ENUM("available", "busy", "unavailable"),
      defaultValue: "available",
    },
    status: {
      type: DataTypes.ENUM("active", "inactive", "suspended"),
      defaultValue: "active",
    },
    is_onboarded: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    onboarded_at: {
      type: DataTypes.DATE,
    },
    // Joining from a talent page needs the organization's approval when its page asks for it.
    pool_status: {
      type: DataTypes.STRING(20),
      allowNull: false,
      defaultValue: "approved",
      validate: { isIn: [["pending", "approved", "declined", "left"]] },
    },
    pool_decided_at: { type: DataTypes.DATE },
    pool_left_at: { type: DataTypes.DATE },
    pool_decided_by_user_id: { type: DataTypes.UUID },
    consented_at: { type: DataTypes.DATE },
    joined_via: { type: DataTypes.STRING(30) },
    interested_job_id: { type: DataTypes.UUID },
  },
  {
    sequelize,
    modelName: "Talent",
    tableName: "talents",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: "updated_at",
  },
);

module.exports = Talent;

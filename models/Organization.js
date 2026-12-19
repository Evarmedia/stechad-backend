const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
module.exports = sequelize.define('Organization', {
  organization_id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  slug: { type: DataTypes.STRING(100), allowNull: false, unique: true },
  name: { type: DataTypes.STRING(200), allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'active', validate: { isIn: [['active', 'deactivated', 'suspended', 'archived']] } },
  // Set when an owner deactivates the organization; kept through a platform suspension.
  deactivated_at: { type: DataTypes.DATE, allowNull: true },
  deactivated_by_user_id: { type: DataTypes.UUID, allowNull: true },
  // Set when an owner deletes it: archived at once, data purged after `purge_after`. The row stays.
  archived_at: { type: DataTypes.DATE, allowNull: true },
  archived_by_user_id: { type: DataTypes.UUID, allowNull: true },
  purge_after: { type: DataTypes.DATE, allowNull: true },
  purged_at: { type: DataTypes.DATE, allowNull: true },
  settings: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  // Shared with prospective members by owners/admins; it only creates a pending
  // join request and never grants membership or product access by itself.
  join_code: { type: DataTypes.STRING(16), allowNull: true, unique: true },
  join_code_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  join_code_rotated_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'organizations', timestamps: true, createdAt: 'created_at', updatedAt: 'updated_at' });

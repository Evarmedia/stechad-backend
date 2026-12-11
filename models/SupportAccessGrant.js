const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// A platform operator's time-boxed, read-only view of one organization's HR data.
// Only an organization owner or admin can approve it; the customer can revoke it.
const SupportAccessGrant = sequelize.define('SupportAccessGrant', {
  grant_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  requested_by_user_id: { type: DataTypes.UUID, allowNull: false },
  reason: { type: DataTypes.TEXT, allowNull: false },
  duration_minutes: { type: DataTypes.INTEGER, allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' },
  decided_by_user_id: { type: DataTypes.UUID, allowNull: true },
  decided_at: { type: DataTypes.DATE, allowNull: true },
  expires_at: { type: DataTypes.DATE, allowNull: true },
  ended_by_user_id: { type: DataTypes.UUID, allowNull: true },
  ended_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'support_access_grants', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ fields: ['organization_id', 'status'] }, { fields: ['requested_by_user_id', 'status'] }] });
module.exports = SupportAccessGrant;

const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// A global user's request to join an organization through its join code. It is
// platform membership infrastructure, outside the HR facade, and approval grants
// membership only: product access is always assigned separately.
module.exports = sequelize.define('OrganizationJoinRequest', {
  request_id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending', validate: { isIn: [['pending', 'approved', 'rejected', 'cancelled']] } },
  membership_id: { type: DataTypes.UUID, allowNull: true },
  decided_by_user_id: { type: DataTypes.UUID, allowNull: true },
  decided_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'organization_join_requests', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [
  { unique: true, fields: ['organization_id', 'user_id'], where: { status: 'pending' }, name: 'organization_join_requests_one_pending' },
  { fields: ['organization_id', 'status'] },
  { fields: ['user_id', 'status'] },
] });

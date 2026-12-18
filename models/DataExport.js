const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// An organization or personal data export (see services/dataExport.js).
const DataExport = sequelize.define('DataExport', {
  export_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  kind: { type: DataTypes.STRING(20), allowNull: false },
  organization_id: { type: DataTypes.UUID, allowNull: true },
  requested_by_user_id: { type: DataTypes.UUID, allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' },
  object_name: { type: DataTypes.STRING(512), allowNull: true },
  size_bytes: { type: DataTypes.BIGINT, allowNull: true },
  failure_code: { type: DataTypes.STRING(60), allowNull: true },
  started_at: { type: DataTypes.DATE, allowNull: true },
  completed_at: { type: DataTypes.DATE, allowNull: true },
  expires_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'data_exports', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ fields: ['organization_id', 'created_at'] }, { fields: ['requested_by_user_id', 'created_at'] }, { fields: ['status', 'expires_at'] }] });
module.exports = DataExport;

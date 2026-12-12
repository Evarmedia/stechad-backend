const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// A demo or sales request from the public marketing sites (no organization, no account needed).
const DemoRequest = sequelize.define('DemoRequest', {
  request_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  topic: { type: DataTypes.STRING(10), allowNull: false },
  product_key: { type: DataTypes.STRING(40), allowNull: true },
  full_name: { type: DataTypes.STRING(120), allowNull: true },
  email: { type: DataTypes.STRING(254), allowNull: true },
  company: { type: DataTypes.STRING(160), allowNull: false },
  team_size: { type: DataTypes.STRING(10), allowNull: false },
  country: { type: DataTypes.STRING(80), allowNull: false },
  phone: { type: DataTypes.STRING(40), allowNull: true },
  message: { type: DataTypes.TEXT, allowNull: true },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'new' },
  staff_note: { type: DataTypes.TEXT, allowNull: true },
  source_hash: { type: DataTypes.STRING(64), allowNull: true },
  closed_at: { type: DataTypes.DATE, allowNull: true },
  redacted_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'demo_requests', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ fields: ['status', 'created_at'] }, { fields: ['email', 'created_at'] }, { fields: ['source_hash', 'created_at'] }] });
module.exports = DemoRequest;

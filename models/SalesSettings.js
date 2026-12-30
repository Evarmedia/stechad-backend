const { DataTypes: D } = require('sequelize');
const sequelize = require('../config/database');
// One row ('platform'): who gets a copy of the email about a new demo request.
module.exports = sequelize.define('SalesSettings', {
  settings_key: { type: D.STRING(20), primaryKey: true },
  copy_to: { type: D.JSONB, allowNull: false, defaultValue: [] },
  updated_by_user_id: { type: D.UUID, allowNull: true },
}, { tableName: 'sales_settings', createdAt: 'created_at', updatedAt: 'updated_at' });

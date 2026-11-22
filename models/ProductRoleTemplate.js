const { DataTypes: T } = require('sequelize');
module.exports = require('../config/database').define('ProductRoleTemplate', {
  template_id: { type: T.UUID, primaryKey: true, defaultValue: T.UUIDV4 }, product_key: { type: T.STRING(40), allowNull: false }, version: { type: T.INTEGER, allowNull: false }, roles: { type: T.JSONB, allowNull: false },
}, { tableName: 'product_role_templates', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ unique: true, fields: ['product_key', 'version'] }] });

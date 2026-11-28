const { DataTypes: T } = require('sequelize');
module.exports = require('../config/database').define('OrganizationProduct', {
  activation_id: { type: T.UUID, primaryKey: true, defaultValue: T.UUIDV4 }, organization_id: { type: T.UUID, allowNull: false }, product_key: { type: T.STRING(40), allowNull: false },
  status: { type: T.STRING(20), allowNull: false, defaultValue: 'active' }, source: { type: T.STRING(20), allowNull: false }, eligibility: { type: T.STRING(20), allowNull: false, defaultValue: 'free_manual' }, template_version: { type: T.INTEGER, allowNull: false, defaultValue: 1 },
}, { tableName: 'organization_products', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ unique: true, fields: ['organization_id', 'product_key'] }, { unique: true, fields: ['organization_id', 'product_key', 'activation_id'] }] });

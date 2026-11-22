const { DataTypes: T } = require('sequelize');
module.exports = require('../config/database').define('Product', {
  product_key: { type: T.STRING(40), primaryKey: true }, name: { type: T.STRING(100), allowNull: false }, description: { type: T.STRING(1000), allowNull: false, defaultValue: '' },
  status: { type: T.STRING(20), allowNull: false, defaultValue: 'coming_soon' }, self_service: { type: T.BOOLEAN, allowNull: false, defaultValue: false }, template_version: { type: T.INTEGER, allowNull: true },
}, { tableName: 'products', createdAt: 'created_at', updatedAt: 'updated_at' });

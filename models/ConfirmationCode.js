const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// An emailed six-digit code that confirms a destructive action (see services/confirmationCodes.js).
// Only a hash is stored.
module.exports = sequelize.define('ConfirmationCode', {
  code_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  purpose: { type: DataTypes.STRING(40), allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  organization_id: { type: DataTypes.UUID, allowNull: true },
  subject: { type: DataTypes.STRING(120), allowNull: true }, // what exactly it confirms, when that can change
  code_hash: { type: DataTypes.STRING(128), allowNull: false },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  expires_at: { type: DataTypes.DATE, allowNull: false },
  consumed_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'confirmation_codes', timestamps: true, createdAt: 'created_at', updatedAt: 'updated_at' });

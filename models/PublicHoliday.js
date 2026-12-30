const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// STECHAD's calendar of Nigerian public holidays (services/publicHolidays.js). Each organization holds its own copy in
// `holidays`. Calculated days have a holiday_key; a removed one stays here so that it isn't calculated back in.
const PublicHoliday = sequelize.define('PublicHoliday', {
  public_holiday_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  holiday_key: { type: DataTypes.STRING(60), allowNull: true, unique: true },
  name: { type: DataTypes.STRING(120), allowNull: false },
  date: { type: DataTypes.DATEONLY, allowNull: false },
  expected: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  removed_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'public_holidays', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ fields: ['date'] }] });
module.exports = PublicHoliday;

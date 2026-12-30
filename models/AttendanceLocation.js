const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// Where someone was during an Interval check-in day: at each clock-in, clock-out and "I'm still working", and about
// every 10 minutes between. No coordinates: the device could not find them. Deleted after 90 days.
const AttendanceLocation = sequelize.define('AttendanceLocation', {
  location_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  attendance_id: { type: DataTypes.UUID, allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [['clock_in', 'clock_out', 'still', 'check']] } },
  recorded_at: { type: DataTypes.DATE, allowNull: false },
  latitude: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
  longitude: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
  accuracy: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
  address: { type: DataTypes.TEXT, allowNull: true },
}, { tableName: 'attendance_locations', timestamps: false, indexes: [{ fields: ['attendance_id', 'recorded_at'] }, { fields: ['recorded_at'] }, { fields: ['organization_id'] }, { fields: ['user_id'] }] });
module.exports = AttendanceLocation;

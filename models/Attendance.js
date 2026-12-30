const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/database");

class Attendance extends Model {}

Attendance.init(
  {
    attendance_id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
    user_id: { type: DataTypes.UUID, allowNull: true },
    work_date: { type: DataTypes.DATEONLY, allowNull: false },
    clock_in: { type: DataTypes.DATE, allowNull: false },
    clock_out: { type: DataTypes.DATE, allowNull: true },
    auto_clock_out_at: { type: DataTypes.DATE, allowNull: true },
    clock_out_source: { type: DataTypes.STRING, allowNull: true, validate: { isIn: [["manual", "automatic"]] } },
    work_log: { type: DataTypes.TEXT, allowNull: true },
    status: {
      type: DataTypes.TEXT,
      allowNull: false,
      defaultValue: "present",
      validate: { isIn: [["present", "completed", "absent", "cancelled"]] },
    },
    // Arrival against the organization's start time, beside the status. Null when nobody was due: see utils/punctuality.js.
    punctuality: { type: DataTypes.TEXT, allowNull: true, validate: { isIn: [["early", "on_time", "late"]] } },
    // Interval check-in only (docs/attendance.md): the day's sessions, [{ from, to, by }], and the seconds of the finished
    // ones. clock_in is then the first clock-in and clock_out the last clock-out, empty while clocked in.
    sessions: { type: DataTypes.JSONB, allowNull: true },
    worked_seconds: { type: DataTypes.INTEGER, allowNull: true },
    latitude: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
    longitude: { type: DataTypes.DECIMAL(10, 7), allowNull: true },
    location_accuracy: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
    created_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
    updated_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  },
  {
    sequelize,
    modelName: "Attendance",
    tableName: "attendance_entries",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: "updated_at",
    indexes: [{ unique: true, fields: ["user_id", "work_date"] }],
  }
);

module.exports = Attendance;

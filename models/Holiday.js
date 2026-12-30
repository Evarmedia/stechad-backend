const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/database");

class Holiday extends Model {}

Holiday.init(
  {
    holiday_id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
    name: { type: DataTypes.STRING, allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    type: { type: DataTypes.STRING, allowNull: false, defaultValue: "Public holiday" },
    region: { type: DataTypes.STRING, allowNull: true },
    description: { type: DataTypes.TEXT, allowNull: true },
    // The platform's public holiday this was copied from, until the organization changes it; expected = date not confirmed yet.
    public_holiday_id: { type: DataTypes.UUID, allowNull: true },
    expected: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    created_by: { type: DataTypes.UUID, allowNull: true },
    created_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
    updated_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  },
  {
    sequelize,
    modelName: "Holiday",
    tableName: "holidays",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: "updated_at",
    indexes: [{ unique: true, fields: ["name", "date", "region"] }],
  }
);

module.exports = Holiday;

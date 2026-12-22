const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// Platform AI configuration (one row) and the log of AI actions (see services/ai/).
const AiSettings = sequelize.define('AiSettings', {
  settings_key: { type: DataTypes.STRING(20), primaryKey: true },
  config: { type: DataTypes.JSONB, allowNull: false },
  alerts: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  updated_by_user_id: { type: DataTypes.UUID, allowNull: true },
}, { tableName: 'ai_settings', createdAt: 'created_at', updatedAt: 'updated_at' });
const AiUsage = sequelize.define('AiUsage', {
  usage_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: true }, // null for platform staff tasks
  user_id: { type: DataTypes.UUID, allowNull: true },
  task_key: { type: DataTypes.STRING(60), allowNull: false },
  provider_key: { type: DataTypes.STRING(30), allowNull: true },
  model: { type: DataTypes.STRING(100), allowNull: true },
  input_tokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  output_tokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  cost_usd: { type: DataTypes.DECIMAL(14, 6), allowNull: false, defaultValue: 0 },
  attempts: { type: DataTypes.SMALLINT, allowNull: false, defaultValue: 1 },
  fell_back: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  error_code: { type: DataTypes.STRING(40), allowNull: true },
}, { tableName: 'ai_usage', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ fields: ['created_at'] }, { fields: ['organization_id', 'created_at'] }] });
// Ask your data history, private to its user (services/ai/tasks/askData/history.js).
const AiAskThread = sequelize.define('AiAskThread', {
  thread_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  title: { type: DataTypes.STRING(500), allowNull: false },
  entries: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
}, { tableName: 'ai_ask_threads', createdAt: 'created_at', updatedAt: 'updated_at' });
// Ask your data pins on a person's admin dashboard (services/ai/tasks/askData/pins.js).
const AiAskPin = sequelize.define('AiAskPin', {
  pin_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  user_id: { type: DataTypes.UUID, allowNull: false },
  thread_id: { type: DataTypes.UUID, allowNull: true },
  entry_index: { type: DataTypes.SMALLINT, allowNull: true },
  plan: { type: DataTypes.JSONB, allowNull: false },
  rolling: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  position: { type: DataTypes.SMALLINT, allowNull: false, defaultValue: 0 },
}, { tableName: 'ai_ask_pins', createdAt: 'created_at', updatedAt: 'updated_at' });
module.exports = { AiSettings, AiUsage, AiAskThread, AiAskPin };

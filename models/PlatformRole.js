const { DataTypes: D } = require('sequelize');
const sequelize = require('../config/database');
// A platform role. Read what it allows with permissionsOf() in services/platformCatalog.js. Deleted roles stay, for the
// history of who held them.
module.exports = sequelize.define('PlatformRole', {
  role_id: { type: D.UUID, primaryKey: true, defaultValue: D.UUIDV4 },
  role_key: { type: D.STRING(60), allowNull: false, unique: true },
  name: { type: D.STRING(100), allowNull: false },
  permission_keys: { type: D.JSONB, allowNull: true },
  deleted_at: { type: D.DATE, allowNull: true },
}, { tableName: 'platform_roles', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [] });

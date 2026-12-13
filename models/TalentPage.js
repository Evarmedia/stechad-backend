const { DataTypes } = require('sequelize');
const sequelize = require('../config/database');
// An organization's public talent page. The draft is edited; the published copy is what the public sees.
const TalentPage = sequelize.define('TalentPage', {
  organization_id: { type: DataTypes.UUID, primaryKey: true },
  draft: { type: DataTypes.JSONB, allowNull: false },
  published: { type: DataTypes.JSONB, allowNull: true },
  published_at: { type: DataTypes.DATE, allowNull: true },
  published_by_user_id: { type: DataTypes.UUID, allowNull: true },
  approval_required: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  hide_from_search: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  revision: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
}, { tableName: 'talent_pages', createdAt: 'created_at', updatedAt: 'updated_at' });
// The last published versions, for restoring an earlier page.
const TalentPageVersion = sequelize.define('TalentPageVersion', {
  version_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  content: { type: DataTypes.JSONB, allowNull: false },
  published_by_user_id: { type: DataTypes.UUID, allowNull: false },
  published_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, { tableName: 'talent_page_versions', timestamps: false, indexes: [{ fields: ['organization_id', 'published_at'] }] });
module.exports = { TalentPage, TalentPageVersion };

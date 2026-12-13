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
// Email invites to the talent pool. The personal code is kept only as a hash.
const TalentPoolInvite = sequelize.define('TalentPoolInvite', {
  invite_id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  organization_id: { type: DataTypes.UUID, allowNull: false },
  email: { type: DataTypes.TEXT, allowNull: false },
  code_hash: { type: DataTypes.TEXT, allowNull: true },
  status: { type: DataTypes.TEXT, allowNull: false, defaultValue: 'pending', validate: { isIn: [['pending', 'accepted', 'revoked']] } },
  expires_at: { type: DataTypes.DATE, allowNull: false },
  send_count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  last_sent_at: { type: DataTypes.DATE, allowNull: false },
  invited_by_user_id: { type: DataTypes.UUID, allowNull: false },
  accepted_user_id: { type: DataTypes.UUID, allowNull: true },
  responded_at: { type: DataTypes.DATE, allowNull: true },
}, { tableName: 'talent_pool_invites', createdAt: 'created_at', updatedAt: 'updated_at', indexes: [{ fields: ['organization_id', 'created_at'] }] });
module.exports = { TalentPage, TalentPageVersion, TalentPoolInvite };

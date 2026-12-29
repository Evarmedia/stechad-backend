const { Op } = require("sequelize");
const { User, Message, ChatUserState } = require("../services/hrModels");
const sequelize = require("../config/database");
const { getRoleKey, isCustomRole } = require("./roleUtils");
const chatError = (message, status = 400) =>
  Object.assign(new Error(message), { status });
const managerRoles = ["admin", "super_admin", "project_manager"];
const actorRole = async (id, transaction) =>
  getRoleKey(await User.findByPk(id, { transaction }));
const canManage = async (chat, userId, role, transaction) => {
  if (chat.chat_type === 'direct' || chat.created_by !== userId) return false;
  if (process.env.PRODUCT_ACCESS_ENFORCED !== 'true') return managerRoles.includes(role);
  const actor = await User.findByPk(userId, { transaction });
  return require('./permissions').hasPermission(actor, 'hr.chat.manage_groups', { transaction });
};
async function requireManager(chat, userId, transaction) {
  if (!await canManage(chat, userId, await actorRole(userId, transaction), transaction))
    throw chatError(
      "Only the group creator can manage this group, while their role includes managing groups",
      403,
    );
}
const requirePosting = (chat, userId) => {
  if (
    chat.chat_type !== "direct" &&
    chat.posting_policy === "creator_only" &&
    chat.created_by !== userId
  )
    throw chatError("Only the creator can post in this group", 403);
};
function eligibleContacts(filter) {
  if (process.env.PRODUCT_ACCESS_ENFORCED !== 'true') return filter;
  const org = require('../services/tenantContext').getTenantContext().organizationId;
  const m = require('../models'); const q = sequelize.getQueryInterface().queryGenerator;
  const table = (model) => q.quoteTable(model.getTableName());
  const eligible = `EXISTS (SELECT 1 FROM ${table(m.ProductAssignment)} pa JOIN ${table(m.OrganizationProduct)} op ON op.organization_id=pa.organization_id AND op.activation_id=pa.activation_id AND op.product_key=pa.product_key JOIN ${table(m.OrganizationMembership)} om ON om.organization_id=pa.organization_id AND om.membership_id=pa.membership_id AND om.user_id=pa.user_id JOIN ${table(m.HRProfile)} hp ON hp.organization_id=pa.organization_id AND hp.membership_id=pa.membership_id AND hp.user_id=pa.user_id AND hp.role_id=pa.role_id WHERE pa.organization_id=${sequelize.escape(org)} AND pa.user_id="User".user_id AND pa.product_key='hr' AND pa.status='active' AND op.status='active' AND om.status='active' AND hp.deleted_at IS NULL AND hp.archived_at IS NULL)`;
  return { [Op.and]: [filter, require('sequelize').literal(eligible)] };
}
async function contactFilter(userId, context = "direct", transaction) {
  if (!["direct", "group"].includes(context))
    throw chatError("Invalid contact context");
  const actor = await User.findByPk(userId, { transaction });
  const role = getRoleKey(actor);
  const enforced = process.env.PRODUCT_ACCESS_ENFORCED === 'true';
  const permissions = enforced ? await require('./permissions').effectivePermissions(actor, { transaction }) : [];
  if (context === 'group' && !(enforced ? permissions.includes('hr.chat.manage_groups') : managerRoles.includes(role)))
    throw chatError("Your role does not include creating or managing groups", 403);
  if (enforced ? permissions.includes('hr.chat.contacts_all') : ['admin', 'super_admin'].includes(role)) return eligibleContacts({});
  const roles =
    (enforced ? permissions.includes('hr.chat.contacts_project_manager') : role === 'project_manager')
      ? ["talent", "staff", "project_manager"]
      : (enforced ? permissions.includes('hr.chat.contacts_workforce') : role === 'staff' || isCustomRole(actor))
        ? ["staff", "project_manager"]
        : [];
  if (roles.length) return eligibleContacts({ [Op.or]: [{ "$role.role_key$": { [Op.in]: roles } }, { "$role.is_system$": false }] });
  if (!enforced && role !== "talent") return { user_id: { [Op.in]: [] } };
  // Actual incoming direct messages survive personal clearing and soft deletion.
  const incoming = await Message.findAll({
    attributes: ["sender_id"],
    include: [
      {
        association: "chat",
        attributes: [],
        required: true,
        where: {
          chat_type: "direct",
          participants: { [Op.contains]: [userId] },
        },
      },
    ],
    where: {
      sender_id: { [Op.ne]: userId },
      message_type: { [Op.ne]: "system" },
    },
    group: ["Message.sender_id"],
    transaction,
    raw: true,
  });
  return eligibleContacts({ user_id: { [Op.in]: incoming.map((message) => message.sender_id) } });
}
async function requireContacts(ids, userId, context, transaction) {
  const filter = await contactFilter(userId, context, transaction);
  const allowed = await User.findAll({
    where: {
      [Op.and]: [filter, { user_id: { [Op.in]: ids }, is_active: true }],
    },
    attributes: ["user_id"],
    transaction,
  });
  if (allowed.length !== ids.length)
    throw chatError("One or more participants are not eligible contacts", 403);
}
async function userState(chatId, userId, transaction) {
  return (
    (await ChatUserState.findOne({
      where: { chat_id: chatId, user_id: userId },
      transaction,
    })) || {
      cleared_through_sequence: "0",
      unread_since_sequence: "0",
      hidden_through_sequence: null,
      left_through_sequence: null,
    }
  );
}
const after = (sequence, boundary) =>
  BigInt(sequence || 0) > BigInt(boundary || 0);
const visible = (sequence, state) =>
  after(sequence, state.cleared_through_sequence) &&
  (state.left_through_sequence === null ||
    state.left_through_sequence === undefined ||
    BigInt(sequence || 0) <= BigInt(state.left_through_sequence));
const unreadBoundary = (state) =>
  BigInt(state.cleared_through_sequence) > BigInt(state.unread_since_sequence)
    ? state.cleared_through_sequence
    : state.unread_since_sequence;
const sequenceWhere = (state, unread = false) => {
  const range = {
    [Op.gt]: unread ? unreadBoundary(state) : state.cleared_through_sequence,
  };
  if (
    state.left_through_sequence !== null &&
    state.left_through_sequence !== undefined
  )
    range[Op.lte] = state.left_through_sequence;
  return { message_sequence: range };
};
const quoteTable = (name) =>
  sequelize.getQueryInterface().queryGenerator.quoteTable({
    schema: sequelize.schema || "public",
    tableName: name,
  });
module.exports = {
  chatError,
  managerRoles,
  actorRole,
  canManage,
  requireManager,
  requirePosting,
  contactFilter,
  requireContacts,
  userState,
  after,
  visible,
  unreadBoundary,
  sequenceWhere,
  quoteTable,
};

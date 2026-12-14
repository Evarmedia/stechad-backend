const { Op } = require("sequelize");

// Nobody reviews their own leave, expense or invoice. A row whose person was
// permanently deleted keeps a NULL owner and stays reviewable by everyone.
const notOwnedBy = (field, userId) => ({ [Op.and]: [{ [Op.or]: [{ [field]: null }, { [field]: { [Op.ne]: userId } }] }] });

module.exports = { notOwnedBy };

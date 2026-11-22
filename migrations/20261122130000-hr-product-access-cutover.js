'use strict';
// Schema only: authority backfill requires the separately invoked cutover command.
module.exports = {
  async up(q, S) {
    const schema = q.sequelize.options.schema || 'public';
    const table = (tableName) => ({ schema, tableName });
    await q.sequelize.transaction(async (transaction) => {
      if (!await q.tableExists(table('product_access_migration_state'), { transaction })) await q.createTable(table('product_access_migration_state'), {
        migration_key: { type: S.STRING(60), primaryKey: true }, snapshot: { type: S.JSONB, allowNull: true }, completed_at: { type: S.DATE, allowNull: true },
      }, { transaction });
      const quote = q.queryGenerator.quoteTable(table('product_access_migration_state'));
      await q.sequelize.query(`INSERT INTO ${quote} (migration_key) VALUES ('phase3-hr-access') ON CONFLICT DO NOTHING`, { transaction });
      const columns = await q.describeTable(table('invites'), { transaction });
      if (!columns.hr_access_requested) {
        await q.addColumn(table('invites'), 'hr_access_requested', { type: S.BOOLEAN, allowNull: false, defaultValue: false }, { transaction });
        await q.sequelize.query(`UPDATE ${q.queryGenerator.quoteTable(table('invites'))} SET hr_access_requested=true WHERE role_id IS NOT NULL`, { transaction });
      }
      await q.changeColumn(table('invites'), 'role_id', { type: S.UUID, allowNull: true }, { transaction });
      await q.changeColumn(table('users'), 'role_id', { type: S.UUID, allowNull: true }, { transaction });
    });
  },
  async down() { throw new Error('Product access history is retained; use a forward migration'); },
};

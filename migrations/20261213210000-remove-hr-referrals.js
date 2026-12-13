'use strict';
// The HR referral program is removed; a platform-wide one will replace it (issue #68).
// users.referral_code and users.referred_by stay as its base. Everything else goes:
// the referral and reward tables, the reward balance and the hr.referrals.manage permission.
const KEY = 'hr.referrals.manage';
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';

module.exports = {
  async up(queryInterface) {
    const schema = schemaOf(queryInterface);
    await queryInterface.sequelize.transaction(async (transaction) => {
      const run = async (sql, bind) => (await queryInterface.sequelize.query(sql, { transaction, bind }))[0];
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema });
      const exists = async (name) => Boolean((await run('SELECT to_regclass($1) present', [`${schema}.${name}`]))[0].present);
      // user_rewards points at the other two, so it goes first. No CASCADE: anything else
      // that still depends on these tables should stop the migration, not lose its rows.
      for (const name of ['user_rewards', 'referrals', 'rewards']) await run(`DROP TABLE IF EXISTS ${q(name)}`);
      for (const name of ['hr_profiles', 'users']) if (await exists(name)) await run(`ALTER TABLE ${q(name)} DROP COLUMN IF EXISTS reward`);
      if (!(await exists('roles'))) return;
      // Saved roles keep every other key; an unknown key would make the role impossible to save.
      await run(`UPDATE ${q('roles')} SET permission_keys = permission_keys - $1::text WHERE jsonb_typeof(permission_keys) = 'array' AND permission_keys ? $1::text`, [KEY]);
      if (!(await exists('product_role_templates'))) return;
      // New organizations get their roles from the template, so take the key out of it too.
      await run(`UPDATE ${q('product_role_templates')} t SET roles = (
          SELECT jsonb_agg(CASE WHEN jsonb_typeof(role->'permission_keys') = 'array' THEN jsonb_set(role, '{permission_keys}', (role->'permission_keys') - $1::text) ELSE role END ORDER BY position)
          FROM jsonb_array_elements(t.roles) WITH ORDINALITY AS entry(role, position))
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(t.roles) role WHERE role->'permission_keys' ? $1::text)`, [KEY]);
    });
  },
  async down() {
    throw new Error('The HR referral tables and reward balances were dropped; restore them from a database backup taken before 20261213210000');
  },
};

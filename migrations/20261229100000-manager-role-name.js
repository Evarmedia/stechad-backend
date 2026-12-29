'use strict';
// New organizations copy their HR roles from the latest stored template, so the next version of it calls the default
// "Project Manager" role "Manager". Published versions never change, and neither does any existing organization's
// role: its owner can rename it, and the screens follow the name. A template with another name is left alone, which
// also makes this rerunnable.
const { randomUUID } = require('node:crypto');
const FROM = 'Project Manager', TO = 'Manager';
module.exports = {
  async up(queryInterface) {
    const db = queryInterface.sequelize, schema = db.options.schema || process.env.DB_SCHEMA || 'public';
    const table = (tableName) => queryInterface.queryGenerator.quoteTable({ tableName, schema });
    await db.transaction(async (transaction) => {
      const run = (sql, replacements) => db.query(sql, { replacements, transaction });
      const [[product]] = await run(`SELECT template_version FROM ${table('products')} WHERE product_key = 'hr' FOR UPDATE`);
      if (!product) return;
      const [[template]] = await run(`SELECT roles FROM ${table('product_role_templates')} WHERE product_key = 'hr' AND version = :version`, { version: product.template_version });
      if (!template?.roles.some((role) => role.role_key === 'project_manager' && role.name === FROM)) return;
      const roles = template.roles.map((role) => (role.role_key === 'project_manager' ? { ...role, name: TO } : role)), version = product.template_version + 1;
      await run(`INSERT INTO ${table('product_role_templates')} (template_id, product_key, version, roles, created_at, updated_at) VALUES (:id, 'hr', :version, :roles::jsonb, now(), now())`, { id: randomUUID(), version, roles: JSON.stringify(roles) });
      await run(`UPDATE ${table('products')} SET template_version = :version, updated_at = now() WHERE product_key = 'hr'`, { version });
    });
  },
  async down() { throw new Error('Published template versions are kept; publish another version instead'); },
};

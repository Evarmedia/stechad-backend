'use strict';
const { randomUUID } = require('node:crypto');
module.exports = {
  async up(q, S) {
    const schema = q.sequelize.options.schema || 'public';
    const table = (tableName) => ({ tableName, schema });
    const quote = (name) => q.queryGenerator.quoteTable(table(name));
    await q.sequelize.transaction(async (transaction) => {
      const names = new Set((await q.showAllTables({ schema, transaction })).map((t) => typeof t === 'string' ? t : t.tableName));
      const timestamps = { created_at: { type: S.DATE, allowNull: false, defaultValue: S.fn('NOW') }, updated_at: { type: S.DATE, allowNull: false, defaultValue: S.fn('NOW') } };
      const create = async (name, fields) => { if (!names.has(name)) await q.createTable(table(name), { ...fields, ...timestamps }, { transaction }); };
      const columns = await q.describeTable(table('roles'), { transaction });
      for (const [field, definition] of Object.entries({ product_key: { type: S.STRING(40), allowNull: false, defaultValue: 'hr' }, template_key: { type: S.STRING(64), allowNull: true }, template_version: { type: S.INTEGER, allowNull: true }, permissions_managed: { type: S.BOOLEAN, allowNull: false, defaultValue: false } })) if (!columns[field]) await q.addColumn(table('roles'), field, definition, { transaction });
      await create('products', { product_key: { type: S.STRING(40), primaryKey: true }, name: { type: S.STRING(100), allowNull: false }, description: { type: S.STRING(1000), allowNull: false, defaultValue: '' }, status: { type: S.STRING(20), allowNull: false }, self_service: { type: S.BOOLEAN, allowNull: false, defaultValue: false }, template_version: { type: S.INTEGER, allowNull: true } });
      await create('product_role_templates', { template_id: { type: S.UUID, primaryKey: true }, product_key: { type: S.STRING(40), allowNull: false, references: { model: table('products'), key: 'product_key' } }, version: { type: S.INTEGER, allowNull: false }, roles: { type: S.JSONB, allowNull: false } });
      await create('organization_products', { activation_id: { type: S.UUID, primaryKey: true }, organization_id: { type: S.UUID, allowNull: false, references: { model: table('organizations'), key: 'organization_id' } }, product_key: { type: S.STRING(40), allowNull: false, references: { model: table('products'), key: 'product_key' } }, status: { type: S.STRING(20), allowNull: false }, source: { type: S.STRING(20), allowNull: false }, eligibility: { type: S.STRING(20), allowNull: false, defaultValue: 'free_manual' }, template_version: { type: S.INTEGER, allowNull: false, defaultValue: 1 } });
      await create('product_assignments', { assignment_id: { type: S.UUID, primaryKey: true }, organization_id: { type: S.UUID, allowNull: false }, product_key: { type: S.STRING(40), allowNull: false }, activation_id: { type: S.UUID, allowNull: false }, membership_id: { type: S.UUID, allowNull: false }, user_id: { type: S.UUID, allowNull: false }, role_id: { type: S.UUID, allowNull: false }, status: { type: S.STRING(20), allowNull: false } });
      const index = async (name, fields, indexName, unique = false) => { if (!(await q.showIndex(table(name), { transaction })).some((i) => i.name === indexName)) await q.addIndex(table(name), fields, { name: indexName, unique, transaction }); };
      await index('roles', ['organization_id', 'product_key', 'role_id'], 'roles_product_reference', true);
      await index('organization_memberships', ['organization_id', 'membership_id', 'user_id'], 'memberships_product_reference', true);
      await index('product_role_templates', ['product_key', 'version'], 'product_template_version', true);
      await index('organization_products', ['organization_id', 'product_key'], 'organization_product_unique', true);
      await index('organization_products', ['organization_id', 'product_key', 'activation_id'], 'activation_product_reference', true);
      await index('organization_products', ['product_key'], 'activation_product');
      await index('product_assignments', ['organization_id', 'product_key', 'membership_id'], 'product_assignment_member', true);
      await index('product_assignments', ['organization_id', 'product_key', 'role_id'], 'product_assignment_role');
      await index('product_assignments', ['organization_id', 'product_key', 'activation_id'], 'product_assignment_activation');
      await index('product_assignments', ['organization_id', 'membership_id', 'user_id'], 'product_assignment_membership');
      await index('product_assignments', ['user_id', 'status'], 'product_assignment_user');
      const constraint = async (name, tableName, clause) => {
        const [rows] = await q.sequelize.query('SELECT 1 FROM pg_constraint WHERE conname=:name AND connamespace=:schema::regnamespace', { replacements: { name, schema }, transaction });
        if (!rows.length) await q.sequelize.query(`ALTER TABLE ${quote(tableName)} ADD CONSTRAINT "${name}" ${clause}`, { transaction });
      };
      await constraint('product_assignment_activation_fk', 'product_assignments', `FOREIGN KEY (organization_id, product_key, activation_id) REFERENCES ${quote('organization_products')} (organization_id, product_key, activation_id) ON DELETE RESTRICT`);
      await constraint('product_assignment_role_fk', 'product_assignments', `FOREIGN KEY (organization_id, product_key, role_id) REFERENCES ${quote('roles')} (organization_id, product_key, role_id) ON DELETE RESTRICT`);
      await constraint('product_assignment_membership_fk', 'product_assignments', `FOREIGN KEY (organization_id, membership_id, user_id) REFERENCES ${quote('organization_memberships')} (organization_id, membership_id, user_id) ON DELETE RESTRICT`);
      for (const [name, tableName, clause] of [
        ['roles_hr_product', 'roles', "CHECK (product_key='hr')"], ['products_known', 'products', "CHECK (product_key IN ('hr','crm','finance','projects') AND status IN ('available','coming_soon','unavailable'))"],
        ['activation_valid', 'organization_products', "CHECK (product_key='hr' AND status IN ('active','suspended') AND source IN ('self_service','platform','legacy') AND eligibility IN ('free_manual','legacy'))"],
        ['assignment_valid', 'product_assignments', "CHECK (product_key='hr' AND status IN ('active','revoked'))"], ['template_valid', 'product_role_templates', "CHECK (product_key='hr' AND version>0 AND jsonb_typeof(roles)='array')"],
      ]) await constraint(name, tableName, clause);
      for (const [key, name] of [['hr', 'HR'], ['crm', 'CRM'], ['finance', 'Finance'], ['projects', 'Projects']]) await q.sequelize.query(`INSERT INTO ${quote('products')} (product_key,name,description,status,self_service,template_version,created_at,updated_at) VALUES (:key,:name,'',:status,:self,:version,NOW(),NOW()) ON CONFLICT DO NOTHING`, { replacements: { key, name, status: key === 'hr' ? 'available' : 'coming_soon', self: key === 'hr', version: key === 'hr' ? 1 : null }, transaction });
      await q.sequelize.query(`INSERT INTO ${quote('product_role_templates')} (template_id,product_key,version,roles,created_at,updated_at) VALUES (:id,'hr',1,:roles::jsonb,NOW(),NOW()) ON CONFLICT (product_key,version) DO NOTHING`, { replacements: { id: randomUUID(), roles: JSON.stringify(require('../services/hrProductPermissions').templateRoles) }, transaction });
    });
  },
  async down() { throw new Error('Product access and authority history must be retained; use a forward migration'); },
};

'use strict';
// Each organization's public talent page: a draft, the published copy and the last published versions.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (name) => queryInterface.queryGenerator.quoteTable({ tableName: name, schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${q('talent_pages')} (
        organization_id uuid PRIMARY KEY REFERENCES ${q('organizations')}(organization_id) ON DELETE RESTRICT,
        draft jsonb NOT NULL CONSTRAINT talent_pages_draft_valid CHECK (jsonb_typeof(draft) = 'object'),
        published jsonb NULL CONSTRAINT talent_pages_published_valid CHECK (published IS NULL OR jsonb_typeof(published) = 'object'),
        published_at timestamptz NULL,
        published_by_user_id uuid NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        approval_required boolean NOT NULL DEFAULT true,
        hide_from_search boolean NOT NULL DEFAULT false,
        revision integer NOT NULL DEFAULT 1 CONSTRAINT talent_pages_revision_valid CHECK (revision >= 1),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT talent_pages_publication_valid CHECK ((published IS NULL) = (published_at IS NULL))
      )`);
      await run(`CREATE TABLE IF NOT EXISTS ${q('talent_page_versions')} (
        version_id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES ${q('organizations')}(organization_id) ON DELETE RESTRICT,
        content jsonb NOT NULL CONSTRAINT talent_page_versions_content_valid CHECK (jsonb_typeof(content) = 'object'),
        published_by_user_id uuid NOT NULL REFERENCES ${q('users')}(user_id) ON DELETE RESTRICT,
        published_at timestamptz NOT NULL DEFAULT now()
      )`);
      await run(`CREATE INDEX IF NOT EXISTS talent_page_versions_organization_published ON ${q('talent_page_versions')} (organization_id, published_at DESC)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.dropTable({ tableName: 'talent_page_versions', schema: schemaOf(queryInterface) }, { transaction });
      await queryInterface.dropTable({ tableName: 'talent_pages', schema: schemaOf(queryInterface) }, { transaction });
    });
  },
};

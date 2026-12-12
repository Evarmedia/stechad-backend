'use strict';
// Demo and sales requests sent from the public marketing sites. Not tied to an organization:
// the person may not have an account yet. Personal details are removed 12 months after closing.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const table = queryInterface.queryGenerator.quoteTable({ tableName: 'demo_requests', schema: schemaOf(queryInterface) });
      const run = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await run(`CREATE TABLE IF NOT EXISTS ${table} (
        request_id uuid PRIMARY KEY,
        topic varchar(10) NOT NULL CONSTRAINT demo_requests_topic_valid CHECK (topic IN ('demo','sales')),
        product_key varchar(40) NULL CONSTRAINT demo_requests_product_valid CHECK (product_key IN ('hr','crm','finance','projects')),
        full_name varchar(120) NULL,
        email varchar(254) NULL,
        company varchar(160) NOT NULL,
        team_size varchar(10) NOT NULL CONSTRAINT demo_requests_team_size_valid CHECK (team_size IN ('1-5','6-25','26-100','101-500','500+')),
        country varchar(80) NOT NULL,
        phone varchar(40) NULL,
        message text NULL CONSTRAINT demo_requests_message_valid CHECK (message IS NULL OR char_length(message) <= 2000),
        status varchar(20) NOT NULL DEFAULT 'new' CONSTRAINT demo_requests_status_valid CHECK (status IN ('new','contacted','closed')),
        staff_note text NULL CONSTRAINT demo_requests_note_valid CHECK (staff_note IS NULL OR char_length(staff_note) <= 2000),
        source_hash varchar(64) NULL,
        closed_at timestamptz NULL,
        redacted_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT demo_requests_contact_valid CHECK (redacted_at IS NOT NULL OR (full_name IS NOT NULL AND email IS NOT NULL)),
        CONSTRAINT demo_requests_closed_valid CHECK ((status = 'closed') = (closed_at IS NOT NULL))
      )`);
      await run(`CREATE INDEX IF NOT EXISTS demo_requests_status_created ON ${table} (status, created_at)`);
      await run(`CREATE INDEX IF NOT EXISTS demo_requests_email_created ON ${table} (email, created_at)`);
      await run(`CREATE INDEX IF NOT EXISTS demo_requests_source_created ON ${table} (source_hash, created_at)`);
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable({ tableName: 'demo_requests', schema: schemaOf(queryInterface) });
  },
};

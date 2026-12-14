'use strict';
// Plan versions stay immutable once anything uses them (issue #72). Before that, a version
// can be corrected or deleted; any version can be renamed. "Used" means a subscription
// (current or scheduled plan), an invoice or a billing-history entry names the plan.
// Invoices, usage events and history keep their original rules.
const schemaOf = (queryInterface) => queryInterface.sequelize.options.schema || process.env.DB_SCHEMA || 'public';

const invoiceRule = `IF (to_jsonb(NEW)-'status'-'paid_at'-'period_start'-'period_end'-'next_attempt_at'-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'paid_at'-'period_start'-'period_end'-'next_attempt_at'-'updated_at') OR (OLD.status<>'open' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN RAISE EXCEPTION 'Invoice snapshots are immutable'; END IF;`;

const relaxed = (schema) => `CREATE OR REPLACE FUNCTION ${schema}.billing_immutable_record() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE used boolean;
BEGIN
  IF TG_TABLE_NAME='billing_plans' THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %1$I.billing_subscriptions WHERE plan_id=$1 OR pending_plan_id=$1) OR EXISTS (SELECT 1 FROM %1$I.billing_invoices WHERE plan_id=$1) OR EXISTS (SELECT 1 FROM %1$I.billing_history WHERE details::text LIKE ''%%'' || $1::text || ''%%'')', TG_TABLE_SCHEMA) INTO used USING OLD.plan_id;
    IF TG_OP='DELETE' THEN
      IF used THEN RAISE EXCEPTION 'Billing history must be retained'; END IF;
      RETURN OLD;
    END IF;
    IF (to_jsonb(NEW)->'plan_id', to_jsonb(NEW)->'product_key', to_jsonb(NEW)->'plan_key', to_jsonb(NEW)->'version', to_jsonb(NEW)->'visibility') IS DISTINCT FROM (to_jsonb(OLD)->'plan_id', to_jsonb(OLD)->'product_key', to_jsonb(OLD)->'plan_key', to_jsonb(OLD)->'version', to_jsonb(OLD)->'visibility') THEN RAISE EXCEPTION 'A plan version keeps its identity'; END IF;
    IF used AND (to_jsonb(NEW)-'available'-'updated_at'-'name') IS DISTINCT FROM (to_jsonb(OLD)-'available'-'updated_at'-'name') THEN RAISE EXCEPTION 'Publish a new immutable plan version'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Billing history must be retained'; END IF;
  IF TG_TABLE_NAME='billing_invoices' THEN
    ${invoiceRule}
  ELSE RAISE EXCEPTION 'Billing history is append-only'; END IF;
  RETURN NEW;
END $fn$`;

const original = (schema) => `CREATE OR REPLACE FUNCTION ${schema}.billing_immutable_record() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Billing history must be retained'; END IF;
  IF TG_TABLE_NAME='billing_plans' THEN
    IF (to_jsonb(NEW)-'available'-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'available'-'updated_at') THEN RAISE EXCEPTION 'Publish a new immutable plan version'; END IF;
  ELSIF TG_TABLE_NAME='billing_invoices' THEN
    ${invoiceRule}
  ELSE RAISE EXCEPTION 'Billing history is append-only'; END IF;
  RETURN NEW;
END $fn$`;

module.exports = {
  async up(queryInterface) {
    const schema = queryInterface.queryGenerator.quoteIdentifier(schemaOf(queryInterface));
    await queryInterface.sequelize.query(relaxed(schema));
  },
  async down(queryInterface) {
    const schema = queryInterface.queryGenerator.quoteIdentifier(schemaOf(queryInterface));
    await queryInterface.sequelize.query(original(schema));
  },
};

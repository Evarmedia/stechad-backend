'use strict';
const { FREE_PLAN_ID, LEGACY_PLAN_ID, defaultFeatures } = require('../services/billing/domain');
module.exports = {
  async up(q, S) {
    const schema = q.sequelize.options.schema || 'public';
    const table = name => ({ tableName: name, schema });
    const quote = name => q.queryGenerator.quoteTable(table(name));
    const id = () => ({ type: S.UUID, primaryKey: true });
    const uuid = (nullable = false) => ({ type: S.UUID, allowNull: nullable });
    const str = (n, nullable = false) => ({ type: S.STRING(n), allowNull: nullable });
    const date = (nullable = false) => ({ type: S.DATE, allowNull: nullable });
    const integer = (value, nullable = false) => ({ type: S.INTEGER, allowNull: nullable, ...(value === undefined ? {} : { defaultValue: value }) });
    const money = () => ({ type: S.BIGINT, allowNull: false, defaultValue: 0 });
    const boolean = value => ({ type: S.BOOLEAN, allowNull: false, defaultValue: value });
    const json = () => ({ type: S.JSONB, allowNull: false });
    const definitions = {
      billing_plans: { plan_id: id(), product_key: str(40), plan_key: str(64), version: integer(), name: str(100), currency: str(3), base_amount_minor: money(), seat_amount_minor: money(), included_seats: integer(), max_seats: integer(undefined, true), trial_days: integer(14), grace_days: integer(7), features: json(), visibility: str(20), available: boolean(true) },
      billing_accounts: { billing_account_id: id(), organization_id: uuid(), email: str(254) },
      billing_payment_methods: { payment_method_id: id(), organization_id: uuid(), provider_key: str(40), fingerprint: str(64), encrypted_authorization: { type: S.TEXT, allowNull: false }, email: str(254), mode: str(10), reusable: boolean(false) },
      billing_subscriptions: { subscription_id: id(), organization_id: uuid(), product_key: str(40), activation_id: uuid(), plan_id: uuid(), seat_quantity: integer(undefined, true), status: str(20), period_start: date(), period_end: date(), trial_end: date(true), trial_used: boolean(false), cancel_at_period_end: boolean(false), pending_plan_id: uuid(true), pending_seat_quantity: integer(undefined, true), auto_renew: boolean(false), renewal_consent_revision: integer(0), payment_method_id: uuid(true), last_billing_check_at: date(true), revision: integer(1) },
      billing_invoices: { invoice_id: id(), organization_id: uuid(), product_key: str(40), subscription_id: uuid(), billing_account_id: uuid(), plan_id: uuid(), purpose: str(20), period_key: str(100), period_start: date(), period_end: date(), status: str(20), currency: str(3), amount_minor: money(), lines: json(), plan_snapshot: json(), seat_quantity: integer(undefined, true), paid_at: date(true), next_attempt_at: date(true) },
      billing_payments: { payment_id: id(), organization_id: uuid(), invoice_id: uuid(), provider_key: str(40), reference: str(100), status: str(20), checkout_url: { type: S.TEXT }, provider_transaction_id: str(100, true), email: str(254), automatic: boolean(false), consent_auto_renew: boolean(false), consent_revision: integer(0), error_code: str(100, true), next_check_at: date(true) },
      billing_usage_events: { usage_event_id: id(), organization_id: uuid(), product_key: str(40), subscription_id: uuid(), feature_key: str(60), resource_id: uuid(), quantity: integer(1), period_start: date(), period_end: date() },
      billing_history: { history_id: id(), organization_id: uuid(), product_key: str(40), subscription_id: uuid(), action: str(100), details: json() },
      billing_webhooks: { webhook_id: id(), provider_key: str(40), event_key: str(64), event_type: str(80), reference: str(100, true), status: str(20), error_code: str(100, true) },
      billing_migration_state: { migration_key: { ...str(80), primaryKey: true }, snapshot: { type: S.JSONB }, completed_at: date(true) },
    };
    await q.sequelize.transaction(async transaction => {
      const names = new Set((await q.showAllTables({ schema, transaction })).map(t => typeof t === 'string' ? t : t.tableName));
      for (const [name, fields] of Object.entries(definitions)) if (!names.has(name)) await q.createTable(table(name), { ...fields, created_at: { type: S.DATE, allowNull: false, defaultValue: S.fn('NOW') }, updated_at: { type: S.DATE, allowNull: false, defaultValue: S.fn('NOW') } }, { transaction });
      const indexes = [
        ['billing_plans', ['product_key', 'plan_key', 'version'], true], ['billing_plans', ['product_key', 'plan_id'], true],
        ['billing_accounts', ['organization_id'], true], ['billing_accounts', ['organization_id', 'billing_account_id'], true],
        ['billing_payment_methods', ['organization_id', 'provider_key', 'fingerprint'], true], ['billing_payment_methods', ['organization_id', 'payment_method_id'], true],
        ['billing_subscriptions', ['organization_id', 'product_key'], true], ['billing_subscriptions', ['organization_id', 'product_key', 'subscription_id'], true], ['billing_subscriptions', ['organization_id', 'product_key', 'activation_id']], ['billing_subscriptions', ['product_key', 'plan_id']], ['billing_subscriptions', ['product_key', 'pending_plan_id']], ['billing_subscriptions', ['organization_id', 'payment_method_id']], ['billing_subscriptions', ['status', 'period_end']],
        ['billing_invoices', ['subscription_id', 'period_key'], true], ['billing_invoices', ['organization_id', 'invoice_id'], true], ['billing_invoices', ['organization_id', 'created_at']], ['billing_invoices', ['organization_id', 'product_key', 'subscription_id']], ['billing_invoices', ['organization_id', 'billing_account_id']], ['billing_invoices', ['product_key', 'plan_id']],
        ['billing_payments', ['provider_key', 'reference'], true], ['billing_payments', ['provider_key', 'provider_transaction_id'], true], ['billing_payments', ['organization_id', 'invoice_id']], ['billing_payments', ['status', 'next_check_at']],
        ['billing_usage_events', ['organization_id', 'product_key', 'feature_key', 'resource_id'], true], ['billing_usage_events', ['organization_id', 'product_key', 'subscription_id', 'period_start', 'feature_key']],
        ['billing_history', ['organization_id', 'product_key', 'subscription_id', 'created_at']], ['billing_webhooks', ['provider_key', 'event_key'], true], ['billing_webhooks', ['status', 'created_at']],
      ];
      for (let i = 0; i < indexes.length; i++) {
        const [name, fields, unique = false] = indexes[i], indexName = `phase4_idx_${i}`;
        if (!(await q.showIndex(table(name), { transaction })).some(index => index.name === indexName)) await q.addIndex(table(name), fields, { name: indexName, unique, transaction });
      }
      await q.sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS billing_pending_payment ON ${quote('billing_payments')} (invoice_id) WHERE status IN ('initializing','pending','unknown')`, { transaction });
      const constraint = async (name, target, clause) => {
        const [rows] = await q.sequelize.query('SELECT 1 FROM pg_constraint WHERE conname=:name AND connamespace=:schema::regnamespace', { replacements: { name, schema }, transaction });
        if (!rows.length) await q.sequelize.query(`ALTER TABLE ${quote(target)} ADD CONSTRAINT "${name}" ${clause}`, { transaction });
      };
      for (const name of ['billing_accounts', 'billing_payment_methods', 'billing_subscriptions']) await constraint(`${name}_org_fk`, name, `FOREIGN KEY (organization_id) REFERENCES ${quote('organizations')}(organization_id) ON DELETE RESTRICT`);
      await constraint('billing_plan_product_fk', 'billing_plans', `FOREIGN KEY (product_key) REFERENCES ${quote('products')}(product_key) ON DELETE RESTRICT`);
      await constraint('billing_subscription_activation_fk', 'billing_subscriptions', `FOREIGN KEY (organization_id,product_key,activation_id) REFERENCES ${quote('organization_products')}(organization_id,product_key,activation_id) ON DELETE RESTRICT`);
      await constraint('billing_subscription_plan_fk', 'billing_subscriptions', `FOREIGN KEY (product_key,plan_id) REFERENCES ${quote('billing_plans')}(product_key,plan_id) ON DELETE RESTRICT`);
      await constraint('billing_subscription_pending_plan_fk', 'billing_subscriptions', `FOREIGN KEY (product_key,pending_plan_id) REFERENCES ${quote('billing_plans')}(product_key,plan_id) ON DELETE RESTRICT`);
      await constraint('billing_subscription_method_fk', 'billing_subscriptions', `FOREIGN KEY (organization_id,payment_method_id) REFERENCES ${quote('billing_payment_methods')}(organization_id,payment_method_id) ON DELETE RESTRICT`);
      for (const name of ['billing_invoices', 'billing_usage_events', 'billing_history']) await constraint(`${name}_subscription_fk`, name, `FOREIGN KEY (organization_id,product_key,subscription_id) REFERENCES ${quote('billing_subscriptions')}(organization_id,product_key,subscription_id) ON DELETE RESTRICT`);
      await constraint('billing_invoice_account_fk', 'billing_invoices', `FOREIGN KEY (organization_id,billing_account_id) REFERENCES ${quote('billing_accounts')}(organization_id,billing_account_id) ON DELETE RESTRICT`);
      await constraint('billing_invoice_plan_fk', 'billing_invoices', `FOREIGN KEY (product_key,plan_id) REFERENCES ${quote('billing_plans')}(product_key,plan_id) ON DELETE RESTRICT`);
      await constraint('billing_payment_invoice_fk', 'billing_payments', `FOREIGN KEY (organization_id,invoice_id) REFERENCES ${quote('billing_invoices')}(organization_id,invoice_id) ON DELETE RESTRICT`);
      const checks = [
        ['billing_plans', "currency='NGN' AND version>0 AND base_amount_minor BETWEEN 0 AND 1000000000000 AND seat_amount_minor BETWEEN 0 AND 1000000000000 AND included_seats>=0 AND (max_seats IS NULL OR max_seats>=included_seats) AND trial_days BETWEEN 0 AND 90 AND grace_days BETWEEN 0 AND 30 AND jsonb_typeof(features)='object' AND visibility IN ('public','internal')"],
        ['billing_subscriptions', "status IN ('active','trialing','past_due','suspended','canceled','incomplete') AND period_end>period_start AND (seat_quantity IS NULL OR seat_quantity>0) AND (pending_plan_id IS NOT NULL OR pending_seat_quantity IS NULL) AND (status<>'trialing' OR trial_end IS NOT NULL) AND revision>0 AND renewal_consent_revision>=0"],
        ['billing_invoices', "currency='NGN' AND amount_minor BETWEEN 0 AND 1000000000000 AND status IN ('open','paid','void') AND purpose IN ('initial','renewal','usage') AND period_end>period_start AND jsonb_typeof(lines)='array' AND jsonb_typeof(plan_snapshot)='object' AND (status<>'paid' OR paid_at IS NOT NULL)"],
        ['billing_payments', "consent_revision>=0 AND status IN ('initializing','pending','unknown','failed','succeeded')"],
        ['billing_payment_methods', "mode IN ('test','live')"], ['billing_usage_events', "quantity>0 AND feature_key IN ('hr.projects','hr.recruitment') AND period_end>period_start"], ['billing_webhooks', "status IN ('pending','processed','failed','ignored')"],
      ];
      for (const [name, clause] of checks) await constraint(`${name}_valid`, name, `CHECK (${clause})`);
      const schemaQuote = q.queryGenerator.quoteIdentifier(schema);
      await q.sequelize.query(`CREATE OR REPLACE FUNCTION ${schemaQuote}.billing_immutable_record() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN
        IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Billing history must be retained'; END IF;
        IF TG_TABLE_NAME='billing_plans' THEN
          IF (to_jsonb(NEW)-'available'-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'available'-'updated_at') THEN RAISE EXCEPTION 'Publish a new immutable plan version'; END IF;
        ELSIF TG_TABLE_NAME='billing_invoices' THEN
          IF (to_jsonb(NEW)-'status'-'paid_at'-'period_start'-'period_end'-'next_attempt_at'-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'paid_at'-'period_start'-'period_end'-'next_attempt_at'-'updated_at') OR (OLD.status<>'open' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN RAISE EXCEPTION 'Invoice snapshots are immutable'; END IF;
        ELSE RAISE EXCEPTION 'Billing history is append-only'; END IF;
        RETURN NEW;
      END $fn$`, { transaction });
      for (const name of ['billing_plans', 'billing_invoices', 'billing_usage_events', 'billing_history']) {
        await q.sequelize.query(`DROP TRIGGER IF EXISTS billing_immutable ON ${quote(name)}`, { transaction });
        await q.sequelize.query(`CREATE TRIGGER billing_immutable BEFORE UPDATE OR DELETE ON ${quote(name)} FOR EACH ROW EXECUTE FUNCTION ${schemaQuote}.billing_immutable_record()`, { transaction });
      }
      for (const [planId, key, name, visibility, included, max] of [[FREE_PLAN_ID, 'free', 'HR Free', 'public', 5, 5], [LEGACY_PLAN_ID, 'legacy', 'Preserved legacy HR', 'internal', 0, null]]) {
        await q.sequelize.query(`INSERT INTO ${quote('billing_plans')} (plan_id,product_key,plan_key,version,name,currency,base_amount_minor,seat_amount_minor,included_seats,max_seats,trial_days,grace_days,features,visibility,available,created_at,updated_at) VALUES (:id,'hr',:key,1,:name,'NGN',0,0,:included,:max,14,7,:features::jsonb,:visibility,true,now(),now()) ON CONFLICT DO NOTHING`, { replacements: { id: planId, key, name, included, max, features: JSON.stringify(defaultFeatures()), visibility }, transaction });
      }
      await q.sequelize.query(`INSERT INTO ${quote('billing_migration_state')} (migration_key,created_at,updated_at) VALUES ('phase4-billing',now(),now()) ON CONFLICT DO NOTHING`, { transaction });
    });
  },
  async down() { throw new Error('Billing history must be retained; use a forward migration'); },
};

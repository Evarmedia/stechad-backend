// Explicit ownership inventory. users remains the global identity table.
const STECHAD_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const TENANT_TABLES = Object.freeze([
  'admins', 'applications', 'attendance_entries', 'audit_logs', 'chats',
  'ChatParticipants', 'chat_user_states', 'departments', 'expense_claims',
  'holidays', 'interviews', 'invites', 'invoices', 'jobs', 'kpis', 'kpi_appraisals',
  'messages', 'notifications', 'notification_broadcasts', 'projects',
  'project_managers', 'role_permissions', 'roles',
  'organization_products', 'product_assignments',
  'settings', 'talents', 'talent_project', 'leave_requests', 'stored_files',
]);
// These security records belong to global identity/platform authority, never HR.
const GLOBAL_SECURITY_TABLES = Object.freeze([
  'auth_sessions', 'auth_refresh_tokens', 'auth_legacy_exchanges',
  'auth_security_state', 'auth_oauth_attempts', 'platform_roles',
  'platform_role_grants', 'platform_mfa_credentials',
  'platform_recovery_codes', 'platform_session_assurances',
  'products', 'product_role_templates', 'product_access_migration_state',
  'billing_plans', 'billing_webhooks', 'billing_migration_state', 'billing_payment_providers',
  // Platform AI configuration: providers, models, prices and caps (services/ai/settings.js).
  'ai_settings',
  // Platform master switch for HR Payroll (services/payroll/settings.js).
  'payroll_settings',
  // Requests from the public marketing sites, before any organization exists.
  'demo_requests',
  // Who else gets the email about a new demo request (services/demoRequests.js).
  'sales_settings',
  // The platform's calendar of public holidays (services/publicHolidays.js).
  'public_holidays',
  // Last values of contracted legacy HR columns, keyed by global user (ADR 0001).
  'legacy_user_columns_archive',
]);
// Scoped platform billing records own composite constraints in their migration;
// they must never enter the HR facade or the legacy HR ownership backfill.
const PLATFORM_TENANT_TABLES = Object.freeze(['organization_join_requests', 'support_access_grants', 'billing_accounts', 'billing_payment_methods', 'billing_subscriptions', 'billing_invoices', 'billing_payments', 'billing_usage_events', 'billing_history', 'talent_pages', 'talent_page_versions', 'talent_pool_invites',
  // Export jobs: organization exports name their organization; personal ones (no organization) belong to the person.
  'data_exports',
  // Emailed confirmation codes; organization deletion codes name their organization, account ones don't.
  'confirmation_codes',
  // One row per AI action: who, which provider and model, tokens and estimated cost. No prompts or outputs.
  'ai_usage',
  // Ask your data history: questions, plans and summaries, private to the person who asked.
  'ai_ask_threads',
  // Ask your data pins: saved plans on a person's admin dashboard, private to them.
  'ai_ask_pins',
  // Payroll wallets: the application STECHAD reviews, its documents, and the wallet it leads to.
  'payroll_applications', 'payroll_application_documents', 'payroll_wallets',
  // Where people were on Interval check-in days, kept for 90 days (services/intervalAttendance.js).
  'attendance_locations',
  // Pairs of talents an admin said are not the same person (possible duplicate sign-ups).
  'talent_duplicate_dismissals',
  // HR Payroll (docs/payroll.md): pay settings, each member's pay details and their bank accounts,
  // each month's payroll with its payslips and transfers, and withdrawals to the company account.
  'payroll_organization_settings', 'payroll_people', 'payroll_bank_accounts', 'payroll_runs', 'payroll_payslips', 'payroll_payments', 'payroll_withdrawals']);
const PROFILE_FIELDS = Object.freeze([
  'role_id', 'employee_id', 'department_id', 'job_title', 'reports_to_user_id',
  'reporting_manager_mode', 'employment_type', 'hire_date', 'date_of_birth',
  'leave_allowance_days', 'workforce_permissions', 'current_assignment', 'work_region',
  'auto_clock_out_enabled', 'auto_clock_out_time', 'notification_sound_enabled',
  'location_consent_version', 'location_sharing_enabled', 'location_permission_status',
  'browser_latitude', 'browser_longitude', 'browser_location_accuracy',
  'browser_location_updated_at', 'browser_location_address', 'browser_location_city',
  'browser_location_state', 'browser_location_country', 'browser_location_country_code',
  'deleted_at', 'deleted_by_user_id',
]);
// Removed HR tables (migration 20261213210000). A database that still holds them,
// before that migration runs, must not fail the unclassified-table check.
const RETIRED_TABLES = Object.freeze(['referrals', 'rewards', 'user_rewards']);
module.exports = { STECHAD_ORGANIZATION_ID, RETIRED_TABLES, TENANT_TABLES, GLOBAL_SECURITY_TABLES, PLATFORM_TENANT_TABLES, PROFILE_FIELDS };

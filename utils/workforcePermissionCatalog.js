module.exports = [
  ["manage_departments", "Manage departments", true, false, false],
  ["approve_leave", "Approve leave", true, false, false],
  ["approve_expenses", "Approve expenses", true, false, false],
  ["verify_receipts", "Verify expense receipts", true, false, false],
  ["submit_expenses", "Submit expenses", true, true, true],
  ["create_projects", "Create projects", true, true, false],
  ["manage_staff", "Manage staff", true, false, false],
  ["manage_kpis", "Manage KPIs and appraisals", true, false, false],
  ["approve_invoices", "Approve invoices", true, false, false],
].map(([permission_key, name, admin, project_manager, staff]) => ({ permission_key, name, admin, project_manager, staff, super_admin: true }));

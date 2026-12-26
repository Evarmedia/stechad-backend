// HR commercial metadata. HTTP, model, file and realtime adapters share these
// keys; member permissions remain independently owned by hrProductPermissions.
const FEATURES = Object.freeze(['hr.core', 'hr.projects', 'hr.recruitment', 'hr.performance', 'hr.analytics', 'hr.chat', 'hr.talent_page', 'hr.ai', 'hr.payroll']);
const METERS = Object.freeze({ 'hr.projects': 'projects', 'hr.recruitment': 'jobs', 'hr.ai': 'ai_requests', 'hr.payroll': 'payroll_payments' });
const TABLE_FEATURES = Object.freeze({ projects: 'hr.projects', talent_project: 'hr.projects', jobs: 'hr.recruitment', applications: 'hr.recruitment', interviews: 'hr.recruitment', kpis: 'hr.performance', kpi_appraisals: 'hr.performance', chats: 'hr.chat', messages: 'hr.chat', chat_user_states: 'hr.chat' });
const ROUTE_FEATURES = Object.freeze({ '/analytics': 'hr.analytics', '/projects': 'hr.projects', '/jobs': 'hr.recruitment', '/applications': 'hr.recruitment', '/interviews': 'hr.recruitment', '/chat': 'hr.chat', '/assistant': 'hr.ai' });
const featureForRoute = baseUrl => Object.entries(ROUTE_FEATURES).find(([route]) => baseUrl.endsWith(route))?.[1];
const featureForFile = purpose => purpose === 'resumes' ? TABLE_FEATURES.jobs : purpose.includes('chat') ? TABLE_FEATURES.chats : undefined;
module.exports = { FEATURES, METERS, TABLE_FEATURES, featureForRoute, featureForFile };

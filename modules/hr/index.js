// Composition only: retain the existing router/controller/model identities.
// Platform identity, organization management and billing are composed separately.
const routes = Object.freeze({
  talents: 'talentRoutes', pm: 'pmRoutes', admin: 'adminRoutes', jobs: 'jobsRoutes',
  applications: 'applicationRoutes', projects: 'projectRoutes', interviews: 'interviewRoutes',
  upload: 'uploadRoutes', notifications: 'notificationRoutes', analytics: 'analyticsRoutes',
  export: 'exportRoutes', chat: 'chatRoutes', staff: 'staffRoutes',
  'workforce/management': 'managementRoutes', assistant: 'assistantRoutes', payroll: 'payrollRoutes',
});
function mountRoutes(app) {
  for (const [url, name] of Object.entries(routes)) app.use(`/api/${url}`, require(`../../routes/${name}`));
}
function initializeRealtime(app, io) {
  app.set('io', io);
  require('../../utils/events').setRealtime(io);
  require('../../utils/chatSocket').initializeChatSocket(io);
}
function startSchedulers() {
  require('../../services/publicHolidays').startScheduler();
  require('../../utils/holidayNotifications').startHolidayNotificationScheduler();
  void require('../../utils/attendanceScheduler').startAttendanceCloseScheduler();
}
module.exports = { mountRoutes, initializeRealtime, startSchedulers };

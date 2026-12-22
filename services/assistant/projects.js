// Project status for the Assistant (chunk 11b, #18): fixed rules flag each open project, and the AI only
// writes the summary from these flags. Read-only. Admins (manage all) see every project; project managers see
// the projects assigned to them or that they created. Completed and cancelled projects are left out.
const { Op } = require('sequelize');
const { hasHRCapability } = require('../../utils/permissions');

const BEHIND_POINTS = 25, STALE_DAYS = 14, MAX_PER_GROUP = 20, MAX_PROJECTS = 500;
const DAY = 24 * 60 * 60 * 1000;
const isAdmin = (actor) => hasHRCapability(actor, 'hr.projects.manage_all', ['admin', 'super_admin']);
const isManager = (actor) => hasHRCapability(actor, 'hr.projects.manage_assigned', ['project_manager']);
const canSee = async (actor) => await isAdmin(actor) || await isManager(actor);

// One project's flags as of `now`. Pure, so the rules are tested on their own.
function flags(project, now = new Date()) {
  const deadline = project.deadline ? new Date(project.deadline) : null;
  const start = project.start_date ? new Date(project.start_date) : null;
  const progress = Number(project.progress) || 0;
  const out = { overdue: false, behind: false, stalled: false, time_used_percent: null };
  if (project.status === 'on_hold') return out;
  if (deadline && deadline < now) out.overdue = true;
  else if (start && deadline && deadline > start && now > start) {
    out.time_used_percent = Math.round(((now - start) / (deadline - start)) * 100);
    out.behind = progress < out.time_used_percent - BEHIND_POINTS;
  }
  const updated = project.updated_at ? new Date(project.updated_at) : null;
  out.stalled = Boolean(updated && now - updated > STALE_DAYS * DAY);
  return out;
}

const day = (value) => value ? new Date(value).toISOString().slice(0, 10) : null;
function summary(projects, now = new Date()) {
  const groups = { overdue: [], behind: [], stalled: [], on_hold: [] };
  let onTrack = 0;
  for (const project of projects) {
    const flag = flags(project, now);
    const tasks = Array.isArray(project.tasks) ? project.tasks : [];
    const item = {
      title: project.title, status: project.status, priority: project.priority, progress: Number(project.progress) || 0, deadline: day(project.deadline),
      ...(flag.time_used_percent !== null ? { time_used_percent: flag.time_used_percent } : {}),
      days_since_update: project.updated_at ? Math.floor((now - new Date(project.updated_at)) / DAY) : null,
      open_tasks: tasks.filter((task) => !['completed', 'cancelled'].includes(task?.status)).length,
    };
    if (project.status === 'on_hold') groups.on_hold.push(item);
    else if (flag.overdue || flag.behind || flag.stalled) for (const key of ['overdue', 'behind', 'stalled']) { if (flag[key]) groups[key].push(item); }
    else onTrack += 1;
  }
  const byDeadline = (a, b) => String(a.deadline || '9999').localeCompare(String(b.deadline || '9999'));
  return {
    open_projects: projects.length, on_track: onTrack,
    rules: `Overdue: the deadline has passed. Behind: progress is more than ${BEHIND_POINTS} points below the share of time used. Stalled: no update in ${STALE_DAYS} days.`,
    ...Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, rows.sort(byDeadline).slice(0, MAX_PER_GROUP)])),
  };
}

async function status(actor) {
  const { Project, ProjectManager } = require('../hrModels');
  const admin = await isAdmin(actor);
  const where = { status: { [Op.notIn]: ['completed', 'cancelled'] } };
  if (!admin) {
    const manager = await ProjectManager.findOne({ where: { user_id: actor.user_id }, attributes: ['project_managers_id'] });
    where[Op.or] = [{ created_by_user_id: actor.user_id }, ...(manager ? [{ project_managers_id: manager.project_managers_id }] : [])];
  }
  const projects = await Project.findAll({ where, attributes: ['title', 'status', 'priority', 'progress', 'start_date', 'deadline', 'updated_at', 'tasks'], order: [['deadline', 'ASC']], limit: MAX_PROJECTS });
  return { data: summary(projects), link: { label: 'Open projects', path: admin ? '/admin/projects' : '/dashboard/pm/projects' } };
}

module.exports = { canSee, flags, summary, status, BEHIND_POINTS, STALE_DAYS };

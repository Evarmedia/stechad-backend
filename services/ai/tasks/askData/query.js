// Turns a query plan (keys from the catalog) into one parameterised, organization-filtered SQL
// query, and its rows into a table: one row per group, one value column per series. Plans come
// from the AI or from saved history, so every key and value is checked against the catalog first.
const { QueryTypes } = require('sequelize');
const { AREAS, TIME } = require('./catalog');

const MAX_MONTHS = 60, MAX_ROWS = 50;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthKey = (date) => date.toISOString().slice(0, 7);
const addMonths = (key, count) => { const [y, m] = key.split('-').map(Number); return monthKey(new Date(Date.UTC(y, m - 1 + count, 1))); };
const monthsBetween = (from, to) => { const [a, b] = [from, to].map((key) => key.split('-').map(Number)); return (b[0] - a[0]) * 12 + b[1] - a[1]; };
// The last 12 full months and the current one.
const defaultPeriod = (now = new Date()) => ({ from: addMonths(monthKey(now), -12), to: monthKey(now) });

// The areas this organization can ask about: their plan's features (all when billing is off).
const availableAreas = (hasFeature) => Object.fromEntries(Object.entries(AREAS).filter(([, area]) => hasFeature(area.feature)));

// A plan the catalog can run, normalised, or null. `areas` limits it to the organization's plan.
function validatePlan(plan, areas, now = new Date()) {
  if (!plan || typeof plan !== 'object') return null;
  const area = areas[plan.area]; if (!area) return null;
  const metric = area.metrics[plan.metric]; if (!metric) return null;
  const groupings = [...(metric.snapshot ? [] : Object.keys(TIME)), ...Object.keys(area.dimensions)];
  const group_by = plan.group_by || '';
  if (group_by && !groupings.includes(group_by)) return null;
  const split_by = plan.split_by && plan.split_by !== group_by ? plan.split_by : '';
  if (split_by && !area.dimensions[split_by]) return null;
  const filters = [];
  for (const filter of Array.isArray(plan.filters) ? plan.filters : []) {
    if (!area.dimensions[filter?.dimension]) return null;
    const values = [...new Set((Array.isArray(filter.values) ? filter.values : []).filter((value) => typeof value === 'string' && value.trim() && value.length <= 100).map((value) => value.trim()))].slice(0, 20);
    if (values.length) filters.push({ dimension: filter.dimension, values });
  }
  let period = null;
  if (!metric.snapshot) {
    const fallback = defaultPeriod(now);
    const from = MONTH.test(plan.period_from || '') ? plan.period_from : fallback.from;
    let to = MONTH.test(plan.period_to || '') ? plan.period_to : fallback.to;
    if (to > fallback.to) to = fallback.to;
    if (from > to || monthsBetween(from, to) >= MAX_MONTHS) return null;
    period = { from, to, defaulted: !MONTH.test(plan.period_from || '') && !MONTH.test(plan.period_to || '') };
  }
  const chart = ['bar', 'line', 'pie', 'table'].includes(plan.chart) ? plan.chart : 'bar';
  const title = typeof plan.title === 'string' && plan.title.trim() ? plan.title.trim().slice(0, 120) : `${metric.label} by ${(TIME[group_by] || area.dimensions[group_by]?.label || 'total').toLowerCase()}`;
  return { area: plan.area, metric: plan.metric, group_by, split_by, filters, period_from: period?.from || '', period_to: period?.to || '', ...(period?.defaulted ? { period_default: true } : {}), chart, title };
}

// Rejected, cancelled and void records are left out unless the question is about status.
const DROPPED = ['rejected', 'cancelled', 'canceled', 'declined', 'void'];
const leavesOutDropped = (plan) => Boolean(AREAS[plan.area].settled) && plan.group_by !== 'status' && plan.split_by !== 'status' && !plan.filters.some((filter) => filter.dimension === 'status');
const monthName = (key) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
// "Leave · Leave days by department · Jan 2026 to Dec 2026 · Status: Approved"
function describe(plan) {
  const area = AREAS[plan.area], metric = area.metrics[plan.metric];
  const by = plan.group_by ? ` by ${(TIME[plan.group_by] || area.dimensions[plan.group_by].label).toLowerCase()}` : '';
  const split = plan.split_by ? `, split by ${area.dimensions[plan.split_by].label.toLowerCase()}` : '';
  const period = plan.period_from ? ` · ${monthName(plan.period_from)} to ${monthName(plan.period_to)}${plan.period_default ? ' (no period asked: the last 12 months and this one)' : ''}` : ' · as of today';
  const filters = plan.filters.map((filter) => ` · ${area.dimensions[filter.dimension].label}: ${filter.values.join(', ')}`).join('');
  const dropped = leavesOutDropped(plan) ? ' · Rejected and cancelled left out' : '';
  return `${area.label} · ${metric.label}${by}${split}${period}${filters}${dropped}`;
}

// A table name as the database knows it (schema included), for the {table} placeholders.
function tables(sql, db) {
  const generator = db.getQueryInterface().queryGenerator;
  const schema = db.options.schema;
  return sql.replace(/\{(\w+)\}/g, (_, name) => generator.quoteTable(schema ? { tableName: name, schema } : name));
}

// Runs a validated plan for one organization: { columns, rows, unit, truncated, hidden }. Hidden values are null.
const MIN_PEOPLE = 3;
async function runPlan(db, organizationId, plan) {
  const area = AREAS[plan.area], metric = area.metrics[plan.metric];
  const replacements = { org: organizationId };
  const where = [`${area.table}.organization_id = :org`];
  if (metric.where) where.push(metric.where);
  if (leavesOutDropped(plan)) { where.push(`LOWER(${area.settled}::text) NOT IN (:dropped)`); replacements.dropped = DROPPED; }
  if (plan.period_from) {
    where.push(`${metric.date} >= :from AND ${metric.date} < :to`);
    replacements.from = `${plan.period_from}-01`; replacements.to = `${addMonths(plan.period_to, 1)}-01`;
  }
  plan.filters.forEach((filter, index) => { where.push(`${area.dimensions[filter.dimension].sql} IN (:f${index})`); replacements[`f${index}`] = filter.values; });
  const timeSql = (unit) => unit === 'month' ? `TO_CHAR(DATE_TRUNC('month', ${metric.date}), 'YYYY-MM')` : `TO_CHAR(DATE_TRUNC('quarter', ${metric.date}), 'YYYY-"Q"Q')`;
  const groupSql = TIME[plan.group_by] ? timeSql(plan.group_by) : plan.group_by ? area.dimensions[plan.group_by].sql : "'Total'";
  // Money is never added across currencies: without a single currency chosen, each currency is its own series.
  const oneCurrency = plan.group_by === 'currency' || plan.filters.some((filter) => filter.dimension === 'currency' && filter.values.length === 1);
  const splitSql = metric.currency && !oneCurrency ? metric.currency : plan.split_by ? area.dimensions[plan.split_by].sql : null;
  // Below the whole-organization total, a value built from fewer than MIN_PEOPLE people could be one person's.
  const guard = Boolean(area.person) && Boolean(plan.group_by || splitSql || plan.filters.length);
  const sql = tables(`SELECT ${groupSql} AS label, ${splitSql || 'NULL'} AS series, ${metric.sql} AS value${guard ? `, COUNT(DISTINCT ${area.person}) AS people` : ''}
    FROM ${area.from} WHERE ${where.join(' AND ')} GROUP BY 1, 2`, db);
  const raw = await db.query(sql, { replacements, type: QueryTypes.SELECT });

  const series = [...new Set(raw.map((row) => row.series ?? ''))].sort();
  const byLabel = new Map();
  let hidden = false;
  for (const row of raw) {
    const values = byLabel.get(row.label) || Object.fromEntries(series.map((name) => [name, 0]));
    const few = guard && Number(row.people) < MIN_PEOPLE;
    if (few) hidden = true;
    values[row.series ?? ''] = few ? null : Number(row.value) || 0;
    byLabel.set(row.label, values);
  }
  let labels = [...byLabel.keys()];
  if (plan.group_by === 'month' && plan.period_from) {
    // Every month in the period, with zero where nothing happened.
    labels = Array.from({ length: monthsBetween(plan.period_from, plan.period_to) + 1 }, (_, index) => addMonths(plan.period_from, index));
  } else if (TIME[plan.group_by]) labels.sort();
  else {
    const total = (label) => Object.values(byLabel.get(label)).reduce((sum, value) => sum + (value ?? 0), 0);
    labels.sort((a, b) => total(b) - total(a) || String(a).localeCompare(String(b)));
  }
  const truncated = labels.length > MAX_ROWS;
  const rows = labels.slice(0, MAX_ROWS).map((rowLabel) => [plan.group_by === 'month' ? monthName(rowLabel) : rowLabel, ...series.map((name) => byLabel.has(rowLabel) ? byLabel.get(rowLabel)[name] : 0)]);
  const groupLabel = TIME[plan.group_by] || area.dimensions[plan.group_by]?.label || '';
  const columns = [groupLabel, ...(series.length === 1 && series[0] === '' ? [metric.label] : series.map((name) => name || 'None'))];
  return { columns, rows, unit: metric.currency ? 'money' : metric.unit || (metric.average ? 'average' : 'count'), truncated, hidden };
}

// The chart the result can honestly be: lines only over time, pies only for a few parts of a whole.
function chartFor(plan, result) {
  const metric = AREAS[plan.area].metrics[plan.metric];
  if (result.rows.length < 2) return 'table'; // the table always shows; a chart joins it from two rows
  if (TIME[plan.group_by]) return plan.chart === 'bar' ? 'bar' : 'line';
  if (plan.chart === 'pie' && result.columns.length === 2 && result.rows.length <= 6 && !metric.average) return 'pie';
  return 'bar';
}

// Distinct values of the groupings marked `values`, so the AI can match "engineering" to a real name.
async function knownValues(db, organizationId, areas) {
  const out = {};
  for (const [key, area] of Object.entries(areas)) {
    for (const [name, dimension] of Object.entries(area.dimensions)) {
      if (!dimension.values) continue;
      const rows = await db.query(tables(`SELECT DISTINCT ${dimension.sql} AS value FROM ${area.from} WHERE ${area.table}.organization_id = :org ORDER BY 1 LIMIT 50`, db), { replacements: { org: organizationId }, type: QueryTypes.SELECT });
      (out[key] ||= {})[name] = rows.map((row) => row.value).filter(Boolean);
    }
  }
  return out;
}

module.exports = { MIN_PEOPLE, monthKey, addMonths, monthsBetween, availableAreas, validatePlan, describe, runPlan, chartFor, knownValues, defaultPeriod, monthName };

// Interval check-in (docs/attendance.md): a day of sessions that each end by themselves unless the person says they are
// still working, and the trail of places kept beside it. The rules here are plain functions of a day's row; the clock
// itself, with its locks and checks, is in services/workforceActions.js.
const { Op } = require('sequelize');
const { AttendanceLocation, Notification } = require('../models');
const { distanceInKilometers, reverseGeocode, staticMap } = require('../utils/geoapify');

const WARN_MINUTES = 10; // how long before the end "I'm still working" is offered
const POINT_MINUTES = 10, GAP_MINUTES = 20, SAME_PLACE_KM = 0.15, LOOSE_KM = 0.5, KEPT_DAYS = 90, DAY = 24 * 60 * 60 * 1000;
const keptSince = () => new Date(Date.now() - KEPT_DAYS * DAY);
const seconds = (from, to) => Math.max(0, Math.floor((new Date(to) - new Date(from)) / 1000));

// ---- The day ----
// `now` is a moment in the attendance time zone.
const workEnd = (now, plan) => { const [hour, minute] = plan.work_end.split(':').map(Number); return now.clone().startOf('day').hour(hour).minute(minute); };
// When a session that starts, or is renewed, now ends by itself, and what ends it: its interval or the end of the day.
function deadline(now, plan) {
  const end = workEnd(now, plan), interval = now.clone().add(plan.interval_minutes, 'minutes');
  return interval.isBefore(end) ? { at: interval.toDate(), ends: 'interval' } : { at: end.toDate(), ends: 'day' };
}
const openSession = (row, now, plan) => {
  const { at, ends } = deadline(now, plan);
  return { sessions: [...(row?.sessions || []), { from: now.toISOString(), to: null, ends }], worked_seconds: row?.worked_seconds || 0, clock_out: null, clock_out_source: null, status: 'present', auto_clock_out_at: at };
};
const renewSession = (row, now, plan) => {
  const { at, ends } = deadline(now, plan);
  return { sessions: [...row.sessions.slice(0, -1), { ...row.sessions.at(-1), ends }], auto_clock_out_at: at };
};
// Closes the open session: by the person now, or by itself at its deadline.
function closeSession(row, person) {
  const { from, ends } = row.sessions.at(-1), to = person || row.auto_clock_out_at, by = person ? 'person' : ends;
  return { sessions: [...row.sessions.slice(0, -1), { from, to: new Date(to).toISOString(), by }], worked_seconds: row.worked_seconds + seconds(from, to), clock_out: to, clock_out_source: person ? 'manual' : 'automatic', status: 'completed' };
}
// Time worked in the finished sessions of any day, Standard or Interval.
const workedSeconds = (row) => row.sessions ? row.worked_seconds || 0 : row.clock_out && !['absent', 'cancelled'].includes(row.status) ? seconds(row.clock_in, row.clock_out) : 0;

// ---- The trail ----
// Outside the change log on purpose: it must never hold where someone was. No coordinates: the device had none.
const addPoint = (row, kind, at, position, transaction) => AttendanceLocation.create({ organization_id: row.organization_id, attendance_id: row.attendance_id, user_id: row.user_id, kind, recorded_at: at,
  latitude: position?.browser_latitude ?? null, longitude: position?.browser_longitude ?? null, accuracy: position?.browser_location_accuracy ?? null }, { transaction, audit: false });
// The app sends its position every minute; one in ten minutes is kept.
async function addCheck(row, at, position, transaction) {
  const last = await AttendanceLocation.max('recorded_at', { where: { attendance_id: row.attendance_id }, transaction });
  if (!last || at - new Date(last) >= (POINT_MINUTES - 0.5) * 60_000) await addPoint(row, 'check', at, position, transaction);
}
// Once a day, for every organization at once: one that nobody opens any more must not keep its points. Reading a trail
// leaves out older points anyway.
let purged = null;
async function purge() {
  const day = new Date().toISOString().slice(0, 10);
  if (purged === day) return;
  await AttendanceLocation.destroy({ where: { recorded_at: { [Op.lt]: keptSince() } }, hooks: false });
  purged = day;
}

const tellClosed = (row, actionUrl, transaction) => Notification.create({ organization_id: row.organization_id, user_id: row.user_id, title: `You were clocked out at ${require('../utils/attendanceScheduler').getWorkforceMoment(row.clock_out).format('h:mm A')}`, message: 'Your interval ended. Clock back in to continue where your time stopped.', type: 'info', action_url: actionUrl, metadata: { type: 'attendance_interval', attendance_id: row.attendance_id } }, { transaction });

const number = (value) => value == null ? null : Number(value);
// A point known only to within kilometres (a laptop placed by its network) must not swallow real places, so its reach is limited.
const near = (a, b) => distanceInKilometers(a.latitude, a.longitude, b.latitude, b.longitude) <= Math.max(SAME_PLACE_KM, Math.min(LOOSE_KM, Math.max(a.accuracy || 0, b.accuracy || 0) / 1000));
// What the points say, in order: stays at a numbered place, times the device had no location, and times nothing was
// recorded. Points in one place are one stay, and a place someone comes back to keeps its number. Pure.
function trailOf(points, sessions, now = new Date()) {
  const places = [], stops = [];
  for (const session of sessions) {
    const from = +new Date(session.from), to = +new Date(session.to || now);
    const own = points.filter((point) => +new Date(point.recorded_at) >= from && +new Date(point.recorded_at) <= to);
    let last = from, stay = null;
    const gap = (until) => { if (until - last > GAP_MINUTES * 60_000) { stops.push({ kind: 'gap', from: new Date(last).toISOString(), to: new Date(until).toISOString() }); stay = null; } };
    for (const row of own) {
      const at = +new Date(row.recorded_at), iso = new Date(at).toISOString(), point = { id: row.location_id, latitude: number(row.latitude), longitude: number(row.longitude), accuracy: number(row.accuracy), address: row.address };
      gap(at); last = at;
      if (point.latitude === null) { stops.push({ kind: 'unavailable', from: iso, to: iso, during: row.kind }); stay = null; continue; }
      let place = stay && near(places[stay.place - 1], point) ? places[stay.place - 1] : places.find((each) => near(each, point));
      if (!place) places.push(place = { number: places.length + 1, ...point });
      else if (place.accuracy > SAME_PLACE_KM * 1000 && point.accuracy !== null && point.accuracy < place.accuracy) Object.assign(place, point); // a better idea of where it is
      else if (!place.address && point.address) place.address = point.address;
      if (stay?.place === place.number) { stay.to = iso; stay.points += 1; stay.accuracy = Math.max(stay.accuracy ?? 0, point.accuracy ?? 0); }
      else stops.push(stay = { kind: 'place', place: place.number, from: iso, to: iso, points: 1, accuracy: point.accuracy });
    }
    if (own.length) gap(to);
  }
  return { places, stops };
}
const pointsOf = (row) => AttendanceLocation.findAll({ where: { attendance_id: row.attendance_id, organization_id: row.organization_id, recorded_at: { [Op.gte]: keptSince() } }, order: [['recorded_at', 'ASC']] });

// Addresses are looked up the first time someone opens the day, then kept with the point.
// shortcut: 20 lookups each time, so a day with more places gets the rest of its addresses when it is opened again.
async function trail(row) {
  if (!row.sessions) return { places: [], stops: [], kept_days: KEPT_DAYS, expired: false };
  const { places, stops } = trailOf(await pointsOf(row), row.sessions);
  await Promise.all(places.filter((place) => !place.address).slice(0, 20).map(async (place) => {
    try {
      const found = (await reverseGeocode(place.latitude, place.longitude, 6000))?.browser_location_address;
      if (found) { place.address = found; await AttendanceLocation.update({ address: found }, { where: { location_id: place.id, organization_id: row.organization_id }, hooks: false }); }
    } catch (error) { console.warn('Looking up a trail address failed:', error.message); }
  }));
  return { places: places.map(({ id, ...place }) => place), stops, kept_days: KEPT_DAYS, expired: !stops.length && new Date(row.clock_in) < keptSince() };
}
// The day drawn on one map image, its places numbered as in the trail. Null when there is nothing to draw.
async function map(row) {
  const { places, stops } = row.sessions ? trailOf(await pointsOf(row), row.sessions) : { places: [] };
  if (!places.length) return null;
  return staticMap(places, stops.filter((stop) => stop.kind === 'place').map((stop) => places[stop.place - 1]));
}

module.exports = { WARN_MINUTES, workEnd, deadline, openSession, renewSession, closeSession, workedSeconds, addPoint, addCheck, purge, tellClosed, trailOf, trail, map };

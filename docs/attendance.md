# Attendance

Each organization records attendance in one of two ways. Admins choose it in HR Settings, on every plan.

Everyone in the organization clocks in except super admins and talents (`tracksAttendance` in `utils/personalWorkforce.js`). Their requests are refused with 403, and attendance recorded before 31 December 2026 is kept. To give talents clocking back, take `"talent"` out there and in the frontend's `tracksAttendance` (`hr/lib/permissions.ts`).

| | Standard (default) | Interval check-in |
|---|---|---|
| A day | One clock-in, one clock-out | Any number of sessions; the time continues after each one |
| Ends | When the person clocks out | Each session after the interval; the day at the finish time |
| Location | Optional | Required, after the person agrees once |

Early, On time and Late are the same for both: the day's first clock-in against `WORK_START_TIME` and `LATE_AFTER_MINUTES` (`utils/punctuality.js`).

## Choosing it

`GET`, `PUT` and `DELETE /api/admin/attendance-type` (`services/attendanceType.js`). It is kept in the `ATTENDANCE_PLAN` setting as today's plan and the `next` one. A change of type, interval (1 to 8 hours in half-hour steps, default 3) or finish time (default 17:00, after the start time) begins the next day. Until then it can be called off. Everyone who clocks in gets a bell notice each time. Past days are never rewritten.

## Interval check-in

The rules are plain functions in `services/intervalAttendance.js`; the clock, with its locks, is in `services/workforceActions.js`.

- A day is one `attendance_entries` row. `sessions` holds `[{ from, to, by }]` and `worked_seconds` the finished ones. `by` is `person`, `interval` or `day`; the open session has `to: null` and `ends`, what will end it. `clock_in` is the first clock-in and `clock_out` the last clock-out. Both columns are empty on Standard days. Read a day's time with `workedSeconds(row)`, never `clock_out - clock_in`.
- `auto_clock_out_at` is the end of the interval or the finish time, whichever is first. `reconcileUnclosedAttendance` closes the session at exactly that time. It runs on every read and change of attendance, so a server without the scheduler is right too; there the bell notice only comes when someone in the organization next opens attendance.
- `POST /api/staff/attendance/still-working` starts a new interval, in the last 10 minutes of the running one. It is not offered when the finish time ends the session.
- Clocking out needs the day's one work summary; clocking out by itself does not. A day without one still counts.
- After the finish time nobody can clock in until the next day.
- Refusals carry a `code`: `LOCATION_REQUIRED`, `AGREEMENT_REQUIRED` (send `agreed: true`), `DAY_ENDED`, `ALREADY_CLOCKED_IN`, `CLOCKED_OUT`, `TOO_EARLY`.
- The personal "clock out at 5 PM" preference does not apply.

## Location trail

`attendance_locations` keeps a point at each clock-in, renewal and clock-out, and one about every 10 minutes while the app is open and sending `POST /api/staff/location`. **A web app cannot record while it is closed or the phone is locked**; the trail says "nothing recorded" for those times instead of guessing. A device that is allowed to look but finds nothing gives a point without coordinates; a refused one (`location_denied: true`) cannot clock in.

- `GET …/trail` returns numbered places, stays, gaps and unavailable points. `GET …/map` is a PNG from Geoapify's static maps with the same numbers; the key stays on the server and the credits are on the image. Each map costs about 5 to 10 of Geoapify's 3,000 free credits a day, more for a day with many places.
- Under `/api/staff/attendance/:id` for the person, and `/api/admin/users/:id/attendance/:attendance_id` for people who can open the record. Line managers can't see it, and the Stechad Assistant never reads it.
- Points are deleted after 90 days (checked once a day, for every organization at once) and never shown after that. Turning location off stops recording and keeps what was recorded until then. The times and hours stay.
- Points are in the organization's and the person's data exports, and are erased with a deleted account.

## The month

`services/attendanceMonth.js` works out one month for the person's own page and dashboard, the admin's record page (`GET /api/admin/users/:id/attendance?month=YYYY-MM`) and the Assistant. Working days are weekdays that are not a holiday for everyone, from the day the person joined to the day they left. Today counts once they clock in. A day of approved leave counts only if they worked. A worked weekend or holiday adds time, not attendance.

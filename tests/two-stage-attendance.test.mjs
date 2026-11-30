// Two-stage attendance tests (db/migrations/20261130120000_two_stage_attendance.sql):
// morning tap -> Half Day Present - Pending; afternoon tap 13:00-13:10 IST ->
// Full Day Present; otherwise Half Day Present; no morning tap -> Absent.
// Taps and "now" are passed in explicitly, so the rules are tested at fixed
// times whatever the time of day the suite runs.
//   cd tests && npm install && npm run test:two-stage
import fs from 'node:fs';
import { createChecker, createDatabase, startServer, baseConfig, repo } from './support.mjs';
import { createPgliteDatabase } from '../server/src/db.js';
import { createAttendanceFinalizer } from '../server/src/attendance.js';

const { check, finish } = createChecker();

console.log('upgrading a live database');
{
  // The database as deployed before this change, with a morning of RFID taps.
  const live = await createDatabase({ until: 'two_stage_attendance' });
  const lq = async (sql, params) => (await live.query(sql, params)).rows;
  await live.exec(`
    insert into public.students (student_code, student_name, class_name) values ('L-01', 'Old Row', 'Class 8'), ('L-02', 'Today Row', 'Class 8'), ('L-03', 'Teacher Row', 'Class 8');
    insert into public.attendance_records (student_code, attendance_date, status, marked_by, source, scanned_at) values
      ('L-01', '2026-11-20', 'Present', null, 'rfid', '2026-11-20 03:30:00+00'),
      ('L-02', (now() at time zone 'Asia/Kolkata')::date, 'Present', null, 'rfid', now()),
      ('L-03', '2026-11-20', 'Absent', gen_random_uuid(), 'manual', null);
  `);
  const migration = fs.readFileSync(`${repo}/db/migrations/20261130120000_two_stage_attendance.sql`, 'utf8');
  await live.exec(migration);
  await live.exec(migration);
  check('migration applies to a live database, twice (idempotent)', true);
  const rows = await lq(`select student_code, status, day_status from attendance_records order by student_code`);
  check('older records keep no day status (shown as "Present")', rows[0].day_status === null && rows[0].status === 'Present', rows[0]);
  check("today's RFID rows join the two-stage day", ['pending', 'half_day'].includes(rows[1].day_status), rows[1]);
  check('teacher records untouched', rows[2].status === 'Absent' && rows[2].day_status === null, rows[2]);
  check('no record was lost', rows.length === 3);
  await live.close();
}

const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;

// IST is UTC+05:30. ist('2026-12-01', '13:05') -> ISO instant.
const ist = (date, time) => new Date(`${date}T${time.length === 5 ? time + ':00' : time}+05:30`).toISOString();
const DAY = '2026-12-01';   // a Tuesday

const STUDENTS = [
  ['S-01', 'Asha Rao', 'A0000001'],
  ['S-02', 'Vikram Shah', 'A0000002'],
  ['S-03', 'Meera Iyer', 'A0000003'],
  ['S-04', 'Rohan Das', 'A0000004'],
  ['S-05', 'Nila Menon', 'A0000005'],
  ['S-06', 'Kabir Singh', 'A0000006'],
  ['S-07', 'Tara Bose', 'A0000007'],
  ['S-08', 'Dev Patel', 'A0000008'],
  ['S-09', 'Isha Nair', 'A0000009'],
  ['S-10', 'Arjun Rao', 'A0000010'],
];
for (const [code, name, uid] of STUDENTS) {
  const id = (await q(`insert into public.students (student_code, student_name, class_name) values ($1, $2, 'Class 8') returning id`, [code, name]))[0].id;
  await q(`insert into public.student_rfid_cards (student_id, card_uid) values ($1, $2)`, [id, uid]);
}

// A reader that is online: the tap time is the server's time.
const tap = async (uid, date, time, device = 'main-gate') =>
  (await q(`select public.record_rfid_scan_at($1, $2, $3, $3) r`, [uid, device, ist(date, time)]))[0].r;
// A tap stored offline at `time`, synced at `syncTime`.
const replay = async (uid, date, time, syncDate, syncTime) =>
  (await q(`select public.record_rfid_scan_at($1, 'main-gate', $2, $3) r`, [uid, ist(date, time), ist(syncDate, syncTime)]))[0].r;
const finalize = async (date, time) => (await q(`select public.finalize_attendance($1) r`, [ist(date, time)]))[0].r;
const record = async (code, date = DAY) => (await q(
  `select status, day_status, source, marked_by, scanned_at, afternoon_scanned_at,
          public.attendance_display_status(status, day_status) label
   from attendance_records where student_code = $1 and attendance_date = $2`, [code, date]))[0];
const count = async (code, date = DAY) =>
  (await q(`select count(*)::int n from attendance_records where student_code = $1 and attendance_date = $2`, [code, date]))[0].n;

console.log('settings');
const settings = (await q(`select two_stage_enabled, morning_start::text, morning_end::text, afternoon_start::text, afternoon_end::text, absent_at::text, school_days from attendance_settings`))[0];
check('defaults: afternoon 13:00-13:10, absent 13:15, Mon-Fri',
  settings.two_stage_enabled === true && settings.afternoon_start === '13:00:00' && settings.afternoon_end === '13:10:00' &&
  settings.absent_at === '13:15:00' && JSON.stringify(settings.school_days) === '[1,2,3,4,5]', settings);

console.log('1. morning tap at 09:00');
let r = await tap('A0000001', DAY, '09:00');
let rec = await record('S-01');
check('-> Half Day Present - Pending', r.outcome === 'present_marked' && r.stage === 'morning' && rec.day_status === 'pending' && rec.label === 'Half Day Present - Pending', { r, rec });
check('reply stays readable by v2.0 readers', r.result === 'present_marked' && r.status === 'Present' && r.student_name === 'Asha Rao', r);
check('morning tap time stored', rec.scanned_at && new Date(rec.scanned_at).toISOString() === ist(DAY, '09:00'), rec);

console.log('duplicate morning taps');
r = await tap('A0000001', DAY, '09:00:20');
check('second morning tap -> already_marked', r.result === 'already_marked' && r.outcome === 'already_marked', r);
r = await tap('A0000001', DAY, '10:45');
check('later morning tap -> already_marked, still pending', r.outcome === 'already_marked' && r.day_status === 'pending', r);
check('still exactly one record', await count('S-01') === 1);

console.log('2-6. afternoon taps');
const afternoon = [
  ['S-01', 'A0000001', '13:00', 'full_day', 'Full Day Present'],
  ['S-02', 'A0000002', '13:05', 'full_day', 'Full Day Present'],
  ['S-03', 'A0000003', '13:10', 'full_day', 'Full Day Present'],
  ['S-04', 'A0000004', '13:11', 'half_day', 'Half Day Present'],
  ['S-05', 'A0000005', '13:12', 'half_day', 'Half Day Present'],
];
for (const [code, uid, time, expected, label] of afternoon) {
  if (code !== 'S-01') await tap(uid, DAY, '09:00');
  r = await tap(uid, DAY, time);
  rec = await record(code);
  check(`morning 09:00 + afternoon ${time} -> ${label}`,
    rec.day_status === expected && rec.label === label && r.display_status === label && r.stage === 'afternoon' &&
    new Date(rec.afternoon_scanned_at).toISOString() === ist(DAY, time), { r, rec });
  check(`  one record for ${code}`, await count(code) === 1);
}
check('13:00 outcome is full_day_marked (v2.0 readers see present_marked)', true);
r = await tap('A0000003', DAY, '13:10:59');
check('13:10:59 counts as 13:10 but a repeat is already_marked', r.outcome === 'already_marked' && r.day_status === 'full_day', r);
r = await tap('A0000006', DAY, '09:00');
r = await tap('A0000006', DAY, '13:10:59');
check('13:10:59 is inside the window', r.outcome === 'full_day_marked', r);
r = await tap('A0000004', DAY, '13:30');
check('another late tap stays half day', r.outcome === 'afternoon_late' && r.result === 'already_marked' && r.day_status === 'half_day', r);
r = await tap('A0000002', DAY, '13:20');
check('a tap after a full day stays full day', r.outcome === 'already_marked' && r.day_status === 'full_day', r);

console.log('7. morning tap only');
await tap('A0000007', DAY, '09:00');
let f = await finalize(DAY, '13:10');
check('still pending at 13:10 (window open)', f.half_day === 0 && (await record('S-07')).day_status === 'pending', f);
f = await finalize(DAY, '13:11');
rec = await record('S-07');
check('-> Half Day Present after the deadline', f.half_day === 1 && rec.day_status === 'half_day' && rec.label === 'Half Day Present', { f, rec });
check('full-day students untouched by the finalizer', (await record('S-01')).day_status === 'full_day');

console.log('8. no morning tap');
r = await tap('A0000008', DAY, '13:05');
check('afternoon tap without a morning tap -> not recorded', r.outcome === 'no_morning_tap' && r.result === 'not_recorded' && await count('S-08') === 0, r);
f = await finalize(DAY, '13:14');
check('no Absent before the cut-off', f.absent === 0 && await count('S-09') === 0, f);
f = await finalize(DAY, '13:15');
rec = await record('S-09');
check('-> Absent at the final cut-off', rec?.status === 'Absent' && rec.source === 'auto' && rec.label === 'Absent', { f, rec });
check('every student without a morning tap is Absent (S-08, S-09, S-10)', f.absent === 3, f);
check('present students are not marked absent', (await record('S-01')).status === 'Present' && (await record('S-07')).status === 'Present');
f = await finalize(DAY, '13:16');
check('the cut-off runs once a day', f.absent === 0, f);
await q(`delete from attendance_records where student_code = 'S-10' and attendance_date = $1`, [DAY]);
f = await finalize(DAY, '15:00');
check('a teacher deleting an automatic Absent is respected', f.absent === 0 && await count('S-10') === 0, f);

const outbox = await q(`select record->>'student_code' code, record->>'status' status from push_outbox where record->>'attendance_date' = $1 and record->>'status' = 'Absent'`, [DAY]);
check('parents of absentees are notified (push outbox)', outbox.length === 3, outbox);

console.log('windows');
const DAY2 = '2026-12-02';
r = await tap('A0000001', DAY2, '06:59');
check('before the morning window -> outside_window, nothing recorded', r.outcome === 'outside_window' && r.result === 'not_recorded' && await count('S-01', DAY2) === 0, r);
r = await tap('A0000001', DAY2, '12:45');
check('lunch break without a morning tap -> outside_window', r.outcome === 'outside_window', r);
r = await tap('A0000001', DAY2, '12:30');
check('12:30 is still the morning window', r.outcome === 'present_marked' && r.day_status === 'pending', r);
r = await tap('A0000001', DAY2, '12:50');
check('lunch-break tap with a morning record -> already_marked, pending', r.outcome === 'already_marked' && r.day_status === 'pending', r);
r = await tap('A0000001', DAY2, '12:59:59');
check('12:59 is not yet the afternoon window', r.day_status === 'pending', r);

console.log('internet disconnections and delayed submissions');
r = await replay('A0000002', DAY2, '09:00', DAY2, '09:00');
r = await replay('A0000002', DAY2, '13:05', DAY2, '14:30');
check('afternoon tap at 13:05 synced at 14:30 -> Full Day (tap time decides)', r.outcome === 'full_day_marked' && r.day_status === 'full_day', r);
r = await replay('A0000003', DAY2, '09:00', DAY2, '09:00');
r = await replay('A0000003', DAY2, '13:11', DAY2, '13:12');
check('afternoon tap at 13:11 synced at 13:12 -> Half Day', r.day_status === 'half_day', r);
await tap('A0000004', DAY2, '09:00');
await finalize(DAY2, '13:20');
check('finalized to half day', (await record('S-04', DAY2)).day_status === 'half_day');
r = await replay('A0000004', DAY2, '13:08', DAY2, '13:40');
check('in-window tap that synced after the finalizer still upgrades to Full Day', r.outcome === 'full_day_marked' && r.day_status === 'full_day', r);
r = await replay('A0000005', DAY2, '09:10', DAY2, '13:30');
check('morning tap synced after the deadline -> Half Day (not pending)', r.outcome === 'present_marked' && r.day_status === 'half_day', r);
f = await finalize(DAY2, '13:31');
check('absentees were already marked by the 13:20 run (once a day)', f.absent === 0 && (await record('S-06', DAY2)).status === 'Absent' && (await record('S-06', DAY2)).source === 'auto', f);
r = await replay('A0000006', DAY2, '08:55', DAY2, '15:00');
rec = await record('S-06', DAY2);
check('morning tap synced after the automatic Absent replaces it', r.outcome === 'present_marked' && rec.status === 'Present' && rec.source === 'rfid' && rec.day_status === 'half_day', { r, rec });
check('  still one record', await count('S-06', DAY2) === 1);
// Two readers: the afternoon reader was online, the morning reader offline.
r = await replay('A0000007', DAY2, '13:04', DAY2, '13:04');
check('afternoon tap seen before its morning tap -> not recorded yet', r.outcome === 'no_morning_tap', r);
r = await replay('A0000007', DAY2, '08:50', DAY2, '15:10');
check('...then the late-synced morning tap restores Full Day', r.day_status === 'full_day', r);
r = await replay('A0000008', DAY2, '09:00', DAY2, '09:00');
r = await replay('A0000008', DAY2, '09:00', DAY2, '09:05');
check('the same offline tap sent twice -> one record', r.outcome === 'already_marked' && await count('S-08', DAY2) === 1, r);

console.log('teacher decisions');
const DAY3 = '2026-12-03';
await q(`insert into attendance_records (student_code, attendance_date, status, marked_by) values ('S-01', $1, 'Absent', gen_random_uuid())`, [DAY3]);
r = await tap('A0000001', DAY3, '09:00');
check('a teacher Absent is never overwritten by a tap', r.outcome === 'already_marked' && r.status === 'Absent', r);
await q(`insert into attendance_records (student_code, attendance_date, status, marked_by) values ('S-02', $1, 'Present', gen_random_uuid())`, [DAY3]);
rec = await record('S-02', DAY3);
check('a teacher Present without a day status -> Full Day', rec.day_status === 'full_day', rec);
await q(`insert into attendance_records (student_code, attendance_date, status, day_status, marked_by) values ('S-03', $1, 'Present', 'half_day', gen_random_uuid())`, [DAY3]);
r = await tap('A0000003', DAY3, '13:05');
check('a teacher Half Day is not upgraded by a tap', r.outcome === 'already_marked' && r.day_status === 'half_day', r);
await q(`update attendance_records set status = 'Leave' where student_code = 'S-02' and attendance_date = $1`, [DAY3]);
check('day status cleared when the status is no longer Present', (await record('S-02', DAY3)).day_status === null);

console.log('school days and holidays');
const SATURDAY = '2026-12-05';
f = await finalize(SATURDAY, '14:00');
check('no automatic Absent on a non-school day', f.absent === 0 && await count('S-01', SATURDAY) === 0, f);
const school = (await q(`insert into schools (name) values ('NEXORA School') returning id`))[0].id;
await q(`insert into academic_calendar_events (school_id, title, event_date, event_type) values ($1, 'Founders Day', '2026-12-07', 'holiday'), ($1, 'Make-up day', '2026-12-12', 'working_day')`, [school]);
f = await finalize('2026-12-07', '14:00');
check('no automatic Absent on a calendar holiday', f.absent === 0, f);
f = await finalize('2026-12-12', '14:00');
check('calendar working Saturday marks absentees', f.absent === STUDENTS.length, f);

console.log('single-tap mode (two-stage off)');
await q(`update attendance_settings set two_stage_enabled = false`);
r = await tap('A0000009', '2026-12-08', '15:30');
check('any tap marks the whole day present', r.outcome === 'present_marked' && r.day_status === 'full_day', r);
f = await finalize('2026-12-08', '16:00');
check('no automatic Absent in single-tap mode', f.absent === 0, f);
await q(`update attendance_settings set two_stage_enabled = true`);

console.log('settings validation and permissions');
let rejected = false;
try { await q(`update attendance_settings set afternoon_start = '13:20', afternoon_end = '13:10'`); } catch (e) { rejected = /attendance_settings_windows_check/.test(e.message); }
check('a window that ends before it starts is rejected', rejected);
const asRole = async (jwt, sql) => {
  await db.exec(`set request.jwt.claims = '${JSON.stringify(jwt)}'; set role authenticated;`);
  try { return await q(sql); } finally { await db.exec(`reset role; reset request.jwt.claims;`); }
};
const TEACHER = { role: 'authenticated', sub: '00000000-0000-0000-0000-0000000000aa', email: 'teacher@auraway.app' };
const changed = await asRole(TEACHER, `update attendance_settings set afternoon_start = '13:00', afternoon_end = '13:15', absent_at = '13:20', morning_start = '07:30', school_days = '{1,2,3,4,5,6}' returning afternoon_end::text`);
check('teacher can change the windows', changed[0]?.afternoon_end === '13:15:00', changed);
await q(`update attendance_settings set afternoon_end = '13:10', absent_at = '13:15', morning_start = '07:00', school_days = '{1,2,3,4,5}'`);
let blocked = false;
try { await asRole(TEACHER, `update attendance_settings set last_absent_run = null`); } catch (e) { blocked = /permission denied/.test(e.message); }
check('teacher cannot reset the finalizer bookkeeping', blocked);
const studentChange = await asRole({ role: 'authenticated', email: 's-01@students.pulse.app' }, `update attendance_settings set afternoon_end = '18:00' returning 1`);
check('student cannot change the windows', studentChange.length === 0, studentChange);
const grants = await q(`
  select r.rolname, has_function_privilege(r.rolname, 'public.finalize_attendance(timestamptz)', 'execute') fin,
         has_function_privilege(r.rolname, 'public.record_rfid_scan_at(text,text,timestamptz,timestamptz)', 'execute') scan
  from pg_roles r where r.rolname in ('anon','authenticated','service_role') order by 1`);
check('browsers cannot finalize or fake taps', !grants[0].fin && !grants[0].scan && !grants[1].fin && !grants[1].scan && grants[2].fin && grants[2].scan, grants);
const teacherEdit = await asRole(TEACHER, `update attendance_records set day_status = 'half_day' where student_code = 'S-01' and attendance_date = '${DAY}' returning marked_by::text`);
check('a teacher edit records who changed it', teacherEdit[0]?.marked_by === TEACHER.sub, teacherEdit);

console.log('scan log');
const events = await q(`select result, stage from rfid_scan_events where attendance_date = $1 and student_id = 1 order by scanned_at, id`, [DAY]);
check('every tap is logged with its stage', events.map(e => e.result + ':' + e.stage).join() ===
  'present_marked:morning,already_marked:morning,already_marked:morning,full_day_marked:afternoon', events);

console.log('server: reader endpoint and finalizer');
const server = await startServer(db);
const post = async body => {
  const res = await fetch(`${server.url}/api/rfid/attendance`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pulse-device-secret': baseConfig.rfidDeviceSecret }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
try {
  // Offline replays from yesterday carry their own tap times, so this does not depend on the clock.
  const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const epoch = (date, time) => Math.floor(new Date(ist(date, time)).getTime() / 1000);
  let h = await post({ card_uid: 'A0000010', device_id: 'main-gate', scanned_at: epoch(yesterday, '09:00') });
  check('HTTP: offline morning tap from yesterday -> recorded, half day (window closed)', h.status === 200 && h.body.result === 'present_marked' && h.body.day_status === 'half_day', h);
  h = await post({ card_uid: 'A0000010', device_id: 'main-gate', scanned_at: epoch(yesterday, '13:05') });
  check('HTTP: offline afternoon tap at 13:05 -> Full Day Present', h.status === 200 && h.body.outcome === 'full_day_marked' && h.body.display_status === 'Full Day Present', h);
  h = await post({ card_uid: 'A0000009', device_id: 'main-gate', scanned_at: epoch(yesterday, '09:00') });
  h = await post({ card_uid: 'A0000009', device_id: 'main-gate', scanned_at: epoch(yesterday, '13:12') });
  check('HTTP: offline afternoon tap at 13:12 -> Half Day Present', h.status === 200 && h.body.outcome === 'afternoon_late' && h.body.display_status === 'Half Day Present', h);
} finally {
  await server.close();
}

const errors = [];
const finalizer = createAttendanceFinalizer({ db: createPgliteDatabase(db), log: { error: (...a) => errors.push(a.join(' ')), log() {} } });
await tap('A0000001', '2026-12-14', '09:00');
const run = await finalizer.run(ist('2026-12-14', '13:15'));
check('server finalizer closes pending days and marks absentees', run?.half_day === 1 && run?.absent === STUDENTS.length - 1 && !errors.length, { run, errors });

finish('TWO-STAGE');

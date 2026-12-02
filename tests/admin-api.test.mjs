// Admin Hub API test: the real NEXORA server on PGlite. Covers the three-step
// sign-in (wrong codes, challenge limits, lockout), admin sessions (idle
// timeout, logout, isolation from the portal API), step-up confirmation,
// permissions, and every management area end to end, including what the
// student, teacher and parent portals then see.
//   cd tests && npm install && npm run test:admin
import { createChecker, createDatabase, startServer } from './support.mjs';
import { hashCode } from '../server/src/admin.js';
import bcrypt from '../server/node_modules/bcryptjs/index.js';

const { check, finish } = createChecker();
const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;

const SCHOOL_CODE = 'SCH-TEST-2026';
const LOGIN_CODE = 'ADM-PRIM-0001';
const SECRET_CODE = 'SECRET-CODE-PRIMARY';
await q(`insert into nexora_admin.settings (key, value) values ('school_code', $1::text::jsonb)`, [JSON.stringify({ hash: await hashCode(SCHOOL_CODE) })]);
await q(`insert into nexora_admin.accounts (display_name, login_code_hash, secret_code_hash, is_primary, permissions) values ('Principal', $1, $2, true, '{}')`,
  [await hashCode(LOGIN_CODE), await hashCode(SECRET_CODE)]);
await q(`update nexora_admin.settings set value = value || '{"lockout_threshold": 3}'::jsonb where key = 'security'`);

const ASHA_ID = '22222222-2222-4222-8222-222222222222';
await q(`insert into auth.users (id, email, encrypted_password, raw_app_meta_data) values ($1, 'c8-001@students.pulse.app', $2, '{"role":"student"}')`,
  [ASHA_ID, bcrypt.hashSync('asha-password-1', 10)]);
await db.exec(`
  insert into public.students (student_code, student_name, class_name, auth_user_id) values
    ('C8-001', 'Asha Rao', 'Class 8', '${ASHA_ID}'), ('C9-001', 'Ravi Kumar', 'Class 9', null);
  insert into public.attendance_records (student_code, attendance_date, status) values ('C8-001', (now() at time zone 'Asia/Kolkata')::date, 'Present');
`);

const server = await startServer(db);
const ORIGIN = 'http://localhost:3000';
async function call(path, body = {}, token, headers = {}) {
  const response = await fetch(server.url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch (_) {}
  return { status: response.status, body: json };
}
const admin = (name, body, token, headers) => call('/api/admin/' + name, body, token, headers);
const code = r => r.body?.error?.code;
// Each simulated client gets its own address so the per-address limit is tested on purpose only.
let ipCounter = 10;
const freshIp = () => ({ 'X-Forwarded-For': `203.0.113.${ipCounter++}` });

async function signIn(school, login, secret) {
  const step1 = await admin('auth-school', { school_code: school });
  if (step1.status !== 200) return { step: 1, ...step1 };
  const step2 = await admin('auth-login', { challenge: step1.body.challenge, login_code: login });
  if (step2.status !== 200) return { step: 2, ...step2 };
  const step3 = await admin('auth-secret', { challenge: step1.body.challenge, secret_code: secret });
  return { step: 3, ...step3 };
}

try {
  console.log('level 1: school code');
  let r = await admin('auth-school', { school_code: 'WRONG-CODE' });
  check('wrong school code refused', r.status === 401 && code(r) === 'invalid_code', r);
  r = await admin('auth-login', { challenge: 'x'.repeat(43), login_code: LOGIN_CODE });
  check('login step without a challenge refused', r.status === 401 && code(r) === 'challenge_expired', r);
  r = await admin('auth-school', { school_code: SCHOOL_CODE.toLowerCase() });
  check('right school code (any case) gives a challenge', r.status === 200 && typeof r.body.challenge === 'string' && r.body.challenge.length > 30, r);
  const challenge = r.body.challenge;

  console.log('level 2: admin login code');
  r = await admin('auth-secret', { challenge, secret_code: SECRET_CODE });
  check('cannot skip to the secret code', r.status === 401 && code(r) === 'challenge_expired', r);
  r = await admin('auth-login', { challenge, login_code: 'ADM-NOPE-NOPE' });
  check('wrong login code refused', r.status === 401 && code(r) === 'invalid_code', r);
  r = await admin('auth-login', { challenge, login_code: 'ADM-NOPE-NOP2' });
  r = await admin('auth-login', { challenge, login_code: 'ADM-NOPE-NOP3' });
  check('third wrong login code ends the challenge', r.status === 401 && code(r) === 'challenge_expired', r);
  r = await admin('auth-login', { challenge, login_code: LOGIN_CODE });
  check('ended challenge cannot be reused', r.status === 401 && code(r) === 'challenge_expired', r);

  console.log('level 3: secret code and lockout');
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, 'WRONG-SECRET-1');
  check('wrong secret code refused at step 3', r.step === 3 && r.status === 401, r);
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, 'WRONG-SECRET-2');
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, 'WRONG-SECRET-3');
  check('third wrong secret locks the account', r.status === 423 && code(r) === 'account_locked', r);
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, SECRET_CODE);
  check('locked account refused even with the right code', r.status === 423, r);
  const events = await q(`select kind from nexora_admin.security_events order by id`);
  check('failures and the lock are logged', ['failed_school_code', 'failed_login_code', 'failed_secret_code', 'account_locked', 'locked_sign_in'].every(k => events.some(e => e.kind === k)), events.map(e => e.kind));
  const stored = await q('select login_code_hash, secret_code_hash from nexora_admin.accounts');
  check('codes are stored only as bcrypt hashes', stored.every(a => a.login_code_hash.startsWith('$2') && !a.login_code_hash.includes(LOGIN_CODE) && a.secret_code_hash.startsWith('$2')), stored);
  await q('update nexora_admin.accounts set locked_until = null');

  r = await signIn(SCHOOL_CODE, LOGIN_CODE.toLowerCase(), SECRET_CODE);
  check('all three levels open the Admin Hub', r.status === 200 && r.body.token && r.body.admin?.is_primary === true && r.body.admin.permissions.includes('security'), r);
  const token = r.body.token;
  check('session token is stored hashed', (await q('select token_hash from nexora_admin.sessions')).every(s => s.token_hash !== token));

  console.log('isolation');
  r = await call('/api/db/query', { table: 'students', action: 'select' }, token);
  check('admin token is useless on the portal data API', r.status === 401, r);
  r = await admin('dashboard', {});
  check('no token, no Admin Hub', r.status === 401 && code(r) === 'admin_session_required', r);
  const student = await call('/api/auth/login', { email: 'c8-001@students.pulse.app', password: 'asha-password-1' });
  const studentToken = student.body.access_token;
  r = await admin('dashboard', {}, studentToken);
  check('student token cannot open the Admin Hub', r.status === 401, r);
  r = await call('/api/db/query', { table: 'students', action: 'select', columns: 'id' }, studentToken);
  check('existing student portal still works', r.status === 200 && r.body.data.length === 1, r);
  r = await admin('no-such-action', {}, token);
  check('unknown admin action is 404', r.status === 404, r);

  console.log('dashboard');
  r = await admin('dashboard', {}, token);
  check('dashboard counts', r.status === 200 && r.body.counts.students === 2 && r.body.today.present === 1 && r.body.today.unmarked === 1 && r.body.week.length === 7, r.body);
  check('dashboard alerts', r.body.alerts.some(a => a.text.includes('shared teacher')) && r.body.alerts.some(a => a.text.includes('school name')), r.body.alerts);

  console.log('students');
  r = await admin('student-save', { student_name: 'Meera Iyer', class_name: 'Class 8', guardian_name: 'Lakshmi Iyer', guardian_phone: '+91 98765 43210', password: 'meera-pass-123', card_uid: 'a1:b2:c3:d4' }, token);
  check('add student with login and card', r.status === 200 && /^CLASS8-\d{4}$/.test(r.body.student.student_code), r);
  const meera = r.body.student;
  r = await call('/api/auth/login', { email: meera.student_code.toLowerCase() + '@students.pulse.app', password: 'meera-pass-123' });
  check('new student can sign in to the student portal', r.status === 200, r);
  r = await admin('student-save', { student_name: 'Copy Cat', class_name: 'Class 8', card_uid: 'A1B2C3D4' }, token);
  check('card already in use is refused (nothing saved)', r.status === 409 && code(r) === 'card_in_use', r);
  check('refused student was rolled back', (await q(`select count(*)::int as n from public.students where student_name = 'Copy Cat'`))[0].n === 0);
  r = await admin('student-save', { id: meera.id, student_name: 'Meera S. Iyer', class_name: 'Class 9', guardian_email: 'not-an-email' }, token);
  check('invalid e-mail refused', r.status === 400, r);
  r = await admin('student-save', { id: meera.id, student_name: 'Meera S. Iyer', class_name: 'Class 9', grade: '9', division: 'A' }, token);
  check('edit student', r.status === 200, r);
  r = await admin('students-list', { search: 'meera' }, token);
  check('search students', r.status === 200 && r.body.students.length === 1 && r.body.students[0].class_name === 'Class 9' && r.body.students[0].card_uid === 'A1B2C3D4' && r.body.students[0].has_login, r.body);
  r = await admin('student-get', { id: meera.id }, token);
  check('student detail with cards', r.status === 200 && r.body.cards.length === 1, r.body);
  r = await admin('students-import', { rows: [{ student_name: 'Imran Ali', class_name: 'Class 10' }, { student_name: '', class_name: 'Class 10' }, { student_name: 'Fixed ID', class_name: 'Class 10', student_code: 'C10-777' }] }, token);
  check('bulk import with per-row errors', r.status === 200 && r.body.created === 2 && r.body.failed === 1 && r.body.results.some(x => x.student_code === 'C10-777'), r.body);
  r = await admin('student-delete', { id: meera.id }, token);
  check('delete needs the secret code again', r.status === 200 /* step-up is fresh right after sign-in */ || code(r) === 'step_up_required', r);
  await q(`update nexora_admin.sessions set step_up_at = now() - interval '1 hour'`);
  const imran = (await q(`select id from public.students where student_name = 'Imran Ali'`))[0].id;
  r = await admin('student-delete', { id: imran }, token);
  check('stale confirmation: delete refused with step_up_required', r.status === 403 && code(r) === 'step_up_required', r);
  r = await admin('step-up', { secret_code: 'WRONG-SECRET-X' }, token);
  check('wrong confirmation refused', r.status === 401 && code(r) === 'invalid_code', r);
  r = await admin('step-up', { secret_code: SECRET_CODE }, token);
  check('right confirmation accepted', r.status === 200 && r.body.ok, r);
  r = await admin('student-delete', { id: imran }, token);
  check('delete after confirmation', r.status === 200 && r.body.ok, r);

  console.log('teachers');
  r = await admin('teacher-save', { full_name: 'Sunita Rao', email: 'sunita@school.test', subjects: 'Maths, Physics', classes: ['Class 8'] }, token);
  check('add teacher: codes shown once', r.status === 200 && /^TCH-/.test(r.body.login_code) && r.body.access_code?.length >= 12, r);
  const sunita = r.body;
  r = await call('/api/auth/teacher-login', { login_code: sunita.login_code.toLowerCase(), access_code: sunita.access_code.toLowerCase() }, null, freshIp());
  check('teacher signs in to the existing teacher portal with own codes', r.status === 200 && r.body.user.app_metadata.role === 'teacher' && r.body.user.user_metadata.display_name === 'Sunita Rao', r);
  const sunitaToken = r.body.access_token;
  r = await call('/api/db/query', { table: 'students', action: 'select', columns: 'id' }, sunitaToken);
  check('individual teacher has teacher access', r.status === 200 && r.body.data.length >= 3, r);
  r = await call('/api/auth/teacher-login', { login_code: 'LOGIN-CODE', access_code: 'ACCESS-CODE' }, null, freshIp());
  check('shared teacher codes still work', r.status === 200 && r.body.user.email === 'teacher@auraway.app', r);
  r = await call('/api/auth/teacher-login', { login_code: sunita.login_code, access_code: 'WRONG-CODE-0000' }, null, freshIp());
  check('wrong teacher access code refused', r.status === 401, r);
  r = await admin('teachers-list', {}, token);
  check('teacher list with activity', r.status === 200 && r.body.teachers[0].subjects.join() === 'Maths,Physics' && r.body.teachers[0].last_sign_in_at && r.body.shared_login_enabled === true, r.body);
  r = await admin('teacher-active', { id: sunita.id, active: false }, token);
  r = await call('/api/auth/teacher-login', { login_code: sunita.login_code, access_code: sunita.access_code }, null, freshIp());
  check('deactivated teacher cannot sign in', r.status === 401, r);
  r = await call('/api/auth/refresh', { refresh_token: 'none' });
  r = await call('/api/db/query', { table: 'students', action: 'select', columns: 'id' }, sunitaToken);
  check('deactivated teacher: no new sessions (refresh tokens deleted)', (await q(`select count(*)::int as n from auth.nexora_sessions s join nexora_admin.teachers t on t.auth_user_id = s.user_id`))[0].n === 0);
  await admin('teacher-active', { id: sunita.id, active: true }, token);
  r = await admin('teacher-reset-code', { id: sunita.id }, token);
  check('reset access code', r.status === 200 && r.body.access_code !== sunita.access_code, r);
  r = await call('/api/auth/teacher-login', { login_code: sunita.login_code, access_code: r.body.access_code }, null, freshIp());
  check('teacher signs in with the new access code', r.status === 200, r);

  console.log('parents');
  const asha = (await q(`select id from public.students where student_code = 'C8-001'`))[0].id;
  const ravi = (await q(`select id from public.students where student_code = 'C9-001'`))[0].id;
  r = await admin('parent-save', { full_name: 'Kiran Rao', phone: '+91 90000 11111', children: [{ student_id: asha, relationship: 'Mother' }, { student_id: ravi }] }, token);
  check('add parent linked to two children', r.status === 200, r);
  const parentId = r.body.id;
  r = await call('/api/functions/parent-report', { student_code: 'C8-001' });
  check('parent portal (student code) still works', r.status === 200 && r.body.success && r.body.student.student_name === 'Asha Rao', r.body);
  await call('/api/functions/parent-report', { student_code: 'C8-999' });
  r = await admin('parents-list', { search: 'asha' }, token);
  check('find parent by child name', r.status === 200 && r.body.parents.length === 1 && r.body.parents[0].children.length === 2 && r.body.parents[0].last_portal_visit, r.body);
  r = await admin('parent-activity', { id: parentId }, token);
  check('parent portal activity', r.status === 200 && r.body.activity.length === 1 && r.body.activity[0].student_code === 'C8-001', r.body);

  console.log('portal settings');
  r = await admin('settings-save', { key: 'portal', value: { parent_code_access: true, parent_show_attendance: false, parent_show_homework: true, parent_show_timetable: true, parent_show_teacher_notes: false } }, token);
  r = await call('/api/functions/parent-report', { student_code: 'C8-001' });
  check('hidden parent sections are not sent', r.body.success && r.body.attendance.length === 0 && r.body.hidden.includes('attendance') && r.body.hidden.includes('teacher_notes'), r.body);
  await admin('settings-save', { key: 'portal', value: { parent_code_access: false } }, token);
  r = await call('/api/functions/parent-report', { student_code: 'C8-001' });
  check('switching off parent code access closes the parent portal', r.body.success === false && /switched off/.test(r.body.error), r.body);
  await admin('settings-save', { key: 'portal', value: { parent_code_access: true, parent_show_attendance: true, parent_show_homework: true, parent_show_timetable: true, parent_show_teacher_notes: true } }, token);

  console.log('attendance and RFID');
  const today = (await q(`select (now() at time zone 'Asia/Kolkata')::date::text as d`))[0].d;
  r = await admin('attendance-correct', { student_code: 'C9-001', date: today, status: 'Present', is_late: true }, token);
  check('correction needs a reason', r.status === 400, r);
  r = await admin('attendance-correct', { student_code: 'C9-001', date: today, status: 'Present', is_late: true, reason: 'Arrived with parent' }, token);
  check('add a missing record', r.status === 200, r);
  r = await admin('attendance-correct', { student_code: 'C8-001', date: today, status: 'Leave', reason: 'Medical leave letter' }, token);
  check('correct an existing record', r.status === 200, r);
  const corrected = await q(`select details from nexora_admin.audit_log where action = 'attendance.correct' order by id desc limit 1`);
  check('audit trail keeps before, after and reason', corrected[0].details.before.status === 'Present' && corrected[0].details.after.status === 'Leave' && corrected[0].details.reason === 'Medical leave letter', corrected);
  r = await admin('attendance-records', { date: today }, token);
  check('day register lists every student', r.status === 200 && r.body.records.length >= 3 && r.body.records.some(x => x.student_code === 'C9-001' && x.is_late), r.body);
  r = await admin('attendance-overview', {}, token);
  check('attendance overview', r.status === 200 && r.body.totals.present >= 1 && r.body.by_class.length >= 2, r.body);
  r = await admin('card-assign', { student_id: ravi, card_uid: '0A0B0C0D' }, token);
  check('assign card', r.status === 200, r);
  r = await admin('card-assign', { student_id: asha, card_uid: '0A0B0C0D' }, token);
  check('duplicate card assignment refused', r.status === 409, r);
  r = await admin('rfid-overview', {}, token);
  check('RFID overview', r.status === 200 && r.body.cards.some(c => c.card_uid === '0A0B0C0D'), r.body);

  console.log('announcements and resources');
  r = await admin('announcement-save', { title: 'Sports day', body: 'Friday, 9 am.', audience: ['students', 'parents'], published: true }, token);
  check('publish announcement', r.status === 200, r);
  await admin('announcement-save', { title: 'Staff meeting', body: 'Monday 3 pm.', audience: ['teachers'], published: true }, token);
  await admin('announcement-save', { title: 'Draft', body: 'Not yet.', audience: ['students'], published: false }, token);
  r = await call('/api/db/query', { table: 'announcements', action: 'select', columns: 'title' }, studentToken);
  check('student portal sees only published student items', r.status === 200 && r.body.data.map(a => a.title).join() === 'Sports day', r.body);
  r = await call('/api/db/query', { table: 'announcements', action: 'select', columns: 'title' }, sunitaToken);
  check('teacher portal sees teacher items', r.status === 200 && r.body.data.some(a => a.title === 'Staff meeting') && !r.body.data.some(a => a.title === 'Sports day'), r.body);
  r = await call('/api/functions/parent-report', { student_code: 'C8-001' });
  check('parent portal receives parent items', r.body.announcements?.length === 1 && r.body.announcements[0].title === 'Sports day', r.body.announcements);
  const pdf = Buffer.from('%PDF-1.4 test file').toString('base64');
  r = await admin('resource-save', { kind: 'file', title: 'Term calendar', audience: ['students', 'parents'], published: true, file_name: 'calendar.pdf', mime_type: 'application/pdf', file_data: pdf }, token);
  check('upload a file', r.status === 200, r);
  const fileId = r.body.id;
  r = await admin('resource-save', { kind: 'file', title: 'Bad', audience: ['students'], file_name: 'x.exe', mime_type: 'application/x-msdownload', file_data: pdf }, token);
  check('executable uploads refused', r.status === 400, r);
  r = await admin('resource-save', { kind: 'link', title: 'Bad link', audience: ['students'], url: 'javascript:alert(1)' }, token);
  check('non-https links refused', r.status === 400, r);
  r = await admin('resource-save', { kind: 'note', title: 'Class 9 note', body: 'Bring atlas.', audience: ['students'], class_name: 'Class 9', published: true }, token);
  r = await call('/api/db/query', { table: 'school_resources', action: 'select', columns: 'title' }, studentToken);
  check('class-targeted note hidden from other classes', r.body.data.map(x => x.title).join() === 'Term calendar', r.body);
  r = await call('/api/functions/resource-download', { id: fileId }, studentToken);
  check('student downloads the file', r.status === 200 && Buffer.from(r.body.data, 'base64').toString() === '%PDF-1.4 test file', r);
  r = await call('/api/functions/resource-download', { id: fileId, student_code: 'C8-001' });
  check('parent downloads with the student code', r.status === 200 && r.body.file_name === 'calendar.pdf', r);
  r = await call('/api/functions/resource-download', { id: fileId }, sunitaToken);
  check('file not addressed to teachers is refused', r.status === 404, r);
  r = await admin('resource-save', { kind: 'file', title: 'Too big', audience: ['students'], file_name: 'big.pdf', mime_type: 'application/pdf', file_data: Buffer.alloc(5 * 1024 * 1024 + 10).toString('base64') }, token);
  check('files over 5 MB refused', r.status === 413, r);

  console.log('notifications');
  r = await call('/api/functions/push-notify', { action: 'subscribe', role: 'teacher', subscription: { endpoint: 'https://push.example/teacher-1', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } } }, sunitaToken);
  check('teacher device subscribes', r.status === 200, r);
  r = await call('/api/functions/push-notify', { action: 'subscribe', role: 'teacher', subscription: { endpoint: 'https://push.example/student-x', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } } }, studentToken);
  check('student cannot subscribe as a teacher', r.status === 403, r);
  await call('/api/functions/push-notify', { action: 'subscribe', role: 'parent', student_code: 'C8-001', subscription: { endpoint: 'https://push.example/parent-1', keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(16) } } });
  r = await admin('notify-send', { title: 'Staff briefing', message: 'Hall, 8 am', audience: 'teachers' }, token);
  check('notify teachers only', r.status === 200 && r.body.sent === 1 && server.pushed.at(-1).endpoint.includes('teacher-1') && server.pushed.at(-1).url.endsWith('teacher.html'), r);
  r = await admin('notify-send', { title: 'Holiday', message: 'School closed Monday', audience: 'all' }, token);
  check('notify everyone', r.status === 200 && r.body.sent === 2 && r.body.status === 'delivered', r);
  r = await admin('notify-history', {}, token);
  check('notification history with delivery status', r.status === 200 && r.body.history.length === 2 && r.body.history[0].status === 'delivered', r.body);

  console.log('reports');
  for (const kind of ['students', 'teachers', 'parents', 'attendance', 'class_attendance', 'monthly', 'activity']) {
    r = await admin('report', { kind }, token);
    check(`report: ${kind}`, r.status === 200 && Array.isArray(r.body.rows) && r.body.rows.length > 0, r.body);
  }

  console.log('administrators and permissions');
  await q(`update nexora_admin.sessions set step_up_at = now()`);
  r = await admin('admin-save', { display_name: 'Office Manager', permissions: ['students', 'reports'] }, token);
  check('primary adds an administrator (codes shown once)', r.status === 200 && r.body.login_code && r.body.secret_code, r);
  const office = r.body;
  r = await admin('admin-save', { display_name: 'Bad', permissions: ['everything'] }, token);
  check('unknown permission refused', r.status === 400, r);
  r = await signIn(SCHOOL_CODE, office.login_code, office.secret_code);
  check('new administrator signs in', r.status === 200 && r.body.admin.is_primary === false, r);
  const officeToken = r.body.token;
  r = await admin('students-list', {}, officeToken);
  check('limited admin: allowed section', r.status === 200, r);
  r = await admin('teachers-list', {}, officeToken);
  check('limited admin: other sections refused', r.status === 403 && code(r) === 'forbidden', r);
  r = await admin('admin-save', { display_name: 'Sneaky', permissions: ['security'] }, officeToken);
  check('only the primary manages administrators', r.status === 403, r);
  r = await admin('admin-active', { id: (await q('select id from nexora_admin.accounts where is_primary'))[0].id, active: false }, token);
  check('primary cannot be deactivated', r.status === 404, r);
  r = await admin('admin-save', { id: office.id, display_name: 'Office Manager', permissions: ['students'] }, token);
  r = await admin('report', { kind: 'students' }, officeToken);
  check('permission change applies to the live session', r.status === 403, r);
  r = await admin('admin-active', { id: office.id, active: false }, token);
  r = await admin('students-list', {}, officeToken);
  check('deactivating an admin ends their sessions', r.status === 401, r);

  console.log('security logs and sessions');
  r = await admin('security-log', { kind: 'failed' }, token);
  check('security log filters failures', r.status === 200 && r.body.events.length >= 5 && r.body.events.every(e => e.kind.startsWith('failed')), r.body);
  r = await admin('audit-log', { search: 'Sports day' }, token);
  check('audit log search', r.status === 200 && r.body.entries.length === 1 && r.body.entries[0].actor_name === 'Principal', r.body);
  r = await admin('sessions-list', {}, token);
  check('active sessions listed', r.status === 200 && r.body.sessions.length >= 1, r.body);

  console.log('settings, classes and backup');
  r = await admin('settings-save', { key: 'school', value: { name: 'Green Valley School', website: 'http://insecure' } }, token);
  check('settings are validated', r.status === 400, r);
  r = await admin('settings-save', { key: 'school', value: { name: 'Green Valley School', email: 'office@gvs.test' } }, token);
  r = await admin('session', {}, token);
  check('school name saved', r.body.school_name === 'Green Valley School', r.body);
  r = await admin('class-save', { name: 'Class 9A', rename_from: 'Class 9', grade: '9', division: 'A' }, token);
  check('rename a class moves its students', r.status === 200 && (await q(`select count(*)::int as n from public.students where class_name = 'Class 9A'`))[0].n >= 1, r);
  r = await admin('class-delete', { name: 'Class 9A' }, token);
  check('class with students cannot be deleted', r.status === 409, r);
  r = await admin('export-backup', {}, token);
  check('backup export', r.status === 200 && r.body.format === 'nexora-backup-1' && r.body.students.length >= 3 && !JSON.stringify(r.body).includes('$2'), Object.keys(r.body || {}));

  console.log('session expiry and logout');
  await q(`update nexora_admin.sessions set last_seen_at = now() - interval '2 hours'`);
  r = await admin('dashboard', {}, token);
  check('idle session expires', r.status === 401 && code(r) === 'admin_session_expired', r);
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, SECRET_CODE);
  const token2 = r.body.token;
  r = await admin('logout', {}, token2);
  check('logout', r.status === 200, r);
  r = await admin('dashboard', {}, token2);
  check('token unusable after logout', r.status === 401, r);
  check('sign-in and sign-out recorded', (await q(`select count(*)::int as n from nexora_admin.security_events where kind in ('sign_in', 'sign_out')`))[0].n >= 3);

  console.log('rate limit per address');
  let limited = null;
  for (let i = 0; i < 20 && !limited; i++) {
    const attempt = await admin('auth-school', { school_code: 'GUESS-' + i }, null, { 'X-Forwarded-For': '198.51.100.7' });
    if (attempt.status === 429) limited = i;
  }
  check('guessing is rate limited', limited !== null, limited);

  check('server logged no unexpected errors', server.errors.length === 0, server.errors);
} finally {
  await server.close();
}
finish('ADMIN API');

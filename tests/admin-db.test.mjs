// Admin Hub (database backend) test: the real NEXORA server on PGlite, calling
// public.nexora_admin_api through /api/rpc exactly as the deployed server does.
// Covers the three-step sign-in, lockout, sessions, roles, step-up, every
// management area, teacher roles enforced by row-level security, the data
// explorer, and what the student, teacher and parent portals then see.
//   cd tests && npm install && npm run test:admin
import { createChecker, createDatabase, startServer } from './support.mjs';
import bcrypt from '../server/node_modules/bcryptjs/index.js';

const { check, finish } = createChecker();
const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;

const SCHOOL_CODE = 'SCH-TEST-2026-AB';
const LOGIN_CODE = 'ADM-PRIM-0001';
const SECRET_CODE = 'SECR-ETCO-DEPR-IMAR';
await q(`insert into nexora_admin.settings (key, value) values ('school_code', jsonb_build_object('hash', nexora_admin.hash_code($1)))
         on conflict (key) do update set value = excluded.value`, [SCHOOL_CODE]);
await q(`insert into nexora_admin.accounts (display_name, login_code_hash, login_lookup, secret_code_hash, is_primary)
         values ('Principal', nexora_admin.hash_code($1), nexora_admin.lookup_hash($1), nexora_admin.hash_code($2), true)`, [LOGIN_CODE, SECRET_CODE]);
await q(`update nexora_admin.settings set value = value || '{"lockout_threshold": 3}'::jsonb where key = 'security'`);

const ASHA_ID = '22222222-2222-4222-8222-222222222222';
await q(`insert into auth.users (id, email, encrypted_password, raw_app_meta_data) values ($1, 'c8-001@students.pulse.app', $2, '{"role":"student"}')`,
  [ASHA_ID, bcrypt.hashSync('asha-password-1', 10)]);
await db.exec(`
  insert into public.students (student_code, student_name, class_name, auth_user_id) values
    ('C8-001', 'Asha Rao', 'Class 8', '${ASHA_ID}'), ('C9-001', 'Ravi Kumar', 'Class 9', null);
  insert into public.attendance_records (student_code, attendance_date, status) values ('C8-001', (now() at time zone 'Asia/Kolkata')::date, 'Present');
  insert into public.student_marks (student_id, exam_name, subject, marks_obtained, marks_total, assessed_on, created_by)
    select 1, 'Term 1', 'Maths', 41, 50, current_date, id from auth.users where email = 'teacher@auraway.app';
`);

const server = await startServer(db);
const ORIGIN = 'http://localhost:3000';
async function post(path, body, token, headers = {}) {
  const response = await fetch(server.url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch (_) {}
  return { status: response.status, body: json };
}
// The Admin Hub's own call: an anonymous RPC; the admin token travels as an argument.
async function admin(action, body = {}, token = null) {
  const r = await post('/api/rpc/nexora_admin_api', { p_action: action, p_token: token, p_body: body });
  if (r.status !== 200) return { httpStatus: r.status, error: r.body?.error };
  return r.body.data;
}
const code = r => r?.error?.code;
const hash = text => bcrypt.hashSync(text, 10);

async function signIn(school, login, secret) {
  const s1 = await admin('auth-school', { school_code: school });
  if (s1.error) return { step: 1, ...s1 };
  const s2 = await admin('auth-login', { challenge: s1.challenge, login_code: login });
  if (s2.error) return { step: 2, ...s2 };
  return { step: 3, ...(await admin('auth-secret', { challenge: s1.challenge, secret_code: secret })) };
}

try {
  console.log('level 1: school code');
  let r = await admin('auth-school', { school_code: 'WRONG-CODE' });
  check('wrong school code refused', code(r) === 'invalid_code', r);
  r = await admin('auth-login', { challenge: 'f'.repeat(64), login_code: LOGIN_CODE });
  check('login step without a challenge refused', code(r) === 'challenge_expired', r);
  r = await admin('auth-school', { school_code: SCHOOL_CODE.toLowerCase() });
  check('right school code (any case) gives a challenge', /^[0-9a-f]{64}$/.test(r.challenge || ''), r);
  const challenge = r.challenge;

  console.log('level 2: admin login code');
  r = await admin('auth-secret', { challenge, secret_code: SECRET_CODE });
  check('cannot skip to the secret code', code(r) === 'challenge_expired', r);
  r = await admin('auth-login', { challenge, login_code: 'ADM-NOPE-NOP1' });
  check('wrong login code refused', code(r) === 'invalid_code', r);
  await admin('auth-login', { challenge, login_code: 'ADM-NOPE-NOP2' });
  r = await admin('auth-login', { challenge, login_code: 'ADM-NOPE-NOP3' });
  check('third wrong login code ends the challenge', code(r) === 'challenge_expired', r);
  r = await admin('auth-login', { challenge, login_code: LOGIN_CODE });
  check('ended challenge cannot be reused', code(r) === 'challenge_expired', r);

  console.log('level 3: secret code and lockout');
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, 'WRONG-SECRET-1');
  check('wrong secret code refused at step 3', r.step === 3 && code(r) === 'invalid_code', r);
  await signIn(SCHOOL_CODE, LOGIN_CODE, 'WRONG-SECRET-2');
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, 'WRONG-SECRET-3');
  check('third wrong secret locks the account', code(r) === 'account_locked', r);
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, SECRET_CODE);
  check('locked account refused even with the right code', code(r) === 'account_locked', r);
  const kinds = (await q('select kind from nexora_admin.security_events')).map(e => e.kind);
  check('failures and the lock are logged', ['failed_school_code', 'failed_login_code', 'failed_secret_code', 'account_locked', 'locked_sign_in'].every(k => kinds.includes(k)), kinds);
  const stored = await q('select login_code_hash, secret_code_hash, login_lookup from nexora_admin.accounts');
  check('codes are stored only as salted hashes', stored.every(a => a.secret_code_hash.startsWith('sha256i$20000$') && !JSON.stringify(a).includes(LOGIN_CODE)), stored);
  await q('update nexora_admin.accounts set locked_until = null');

  r = await signIn(SCHOOL_CODE, LOGIN_CODE.toLowerCase(), SECRET_CODE);
  check('all three levels open the Admin Hub', /^[0-9a-f]{64}$/.test(r.token || '') && r.admin?.is_primary === true && r.admin.permissions.includes('data'), r);
  const token = r.token;
  check('session token stored only as a hash', (await q('select token_hash from nexora_admin.sessions')).every(s => s.token_hash !== token));

  console.log('isolation');
  r = await post('/api/db/query', { table: 'students', action: 'select' }, token);
  check('admin token is useless on the portal data API', r.status === 401, r);
  r = await admin('dashboard', {});
  check('no token, no Admin Hub', code(r) === 'admin_session_required', r);
  r = await post('/api/db/query', { table: 'settings', action: 'select' });
  check('browser roles cannot read nexora_admin tables', r.status !== 200, r);
  r = await post('/api/rpc/hash_code', { p_code: 'x' });
  check('internal functions are not callable', r.status === 404, r);
  const student = await post('/api/auth/login', { email: 'c8-001@students.pulse.app', password: 'asha-password-1' });
  const studentToken = student.body.access_token;
  r = await admin('dashboard', {}, studentToken);
  check('a portal token cannot open the Admin Hub', code(r) === 'admin_session_required', r);
  r = await admin('no-such-action', {}, token);
  check('unknown action is not found', code(r) === 'not_found', r);

  console.log('dashboard');
  r = await admin('dashboard', {}, token);
  check('dashboard counts', r.counts?.students === 2 && r.today.present === 1 && r.today.unmarked === 1 && r.week.length === 7, r);
  check('dashboard alerts', r.alerts.some(a => a.text.includes('school name')), r.alerts);

  console.log('students');
  r = await admin('student-save', { student_name: 'Meera Iyer', class_name: 'Class 8', guardian_name: 'Lakshmi Iyer', guardian_phone: '+91 98765 43210', password_hash: hash('meera-pass-123'), card_uid: 'a1:b2:c3:d4' }, token);
  check('add student with login and card', r.ok && /^CLASS8-\d{4}$/.test(r.student.student_code), r);
  const meera = r.student;
  r = await post('/api/auth/login', { email: meera.student_code.toLowerCase() + '@students.pulse.app', password: 'meera-pass-123' });
  check('new student signs in through the existing server', r.status === 200, r);
  r = await admin('student-save', { student_name: 'Copy Cat', class_name: 'Class 8', card_uid: 'A1B2C3D4' }, token);
  check('card already in use is refused', code(r) === 'card_in_use', r);
  check('refused student was rolled back', (await q(`select count(*)::int as n from public.students where student_name = 'Copy Cat'`))[0].n === 0);
  r = await admin('student-save', { student_name: 'X', class_name: 'Class 8', password_hash: 'plain-text-password' }, token);
  check('only bcrypt hashes accepted as passwords', code(r) === 'invalid_input', r);
  r = await admin('student-save', { id: meera.id, student_name: 'Meera S. Iyer', class_name: 'Class 9', guardian_email: 'not-an-email' }, token);
  check('invalid e-mail refused', code(r) === 'invalid_input', r);
  r = await admin('student-save', { id: meera.id, student_name: 'Meera S. Iyer', class_name: 'Class 9', grade: '9', division: 'A' }, token);
  check('edit student', r.ok, r);
  check('edit is audited with old and new values', (await q(`select details from nexora_admin.audit_log where action = 'student.update'`))[0].details.class_name.from === 'Class 8');
  r = await admin('students-list', { search: 'meera' }, token);
  check('search students', r.students?.length === 1 && r.students[0].class_name === 'Class 9' && r.students[0].card_uid === 'A1B2C3D4' && r.students[0].has_login, r);
  r = await admin('student-get', { id: meera.id }, token);
  check('student detail', r.cards?.length === 1 && r.student.student_code === meera.student_code, r);
  r = await admin('students-import', { rows: [{ student_name: 'Imran Ali', class_name: 'Class 10' }, { student_name: '', class_name: 'Class 10' }, { student_name: 'Fixed ID', class_name: 'Class 10', student_code: 'C10-777' }] }, token);
  check('bulk import with per-row errors', r.created === 2 && r.failed === 1 && r.results.some(x => x.student_code === 'C10-777'), r);
  await q(`update nexora_admin.sessions set step_up_at = now() - interval '1 hour'`);
  const imran = (await q(`select id from public.students where student_name = 'Imran Ali'`))[0].id;
  r = await admin('student-delete', { id: imran }, token);
  check('delete needs the secret code again', code(r) === 'step_up_required', r);
  r = await admin('step-up', { secret_code: 'WRONG-SECRET-X' }, token);
  check('wrong confirmation refused', code(r) === 'invalid_code', r);
  r = await admin('step-up', { secret_code: SECRET_CODE }, token);
  check('right confirmation accepted', r.ok, r);
  r = await admin('student-delete', { id: imran }, token);
  check('delete after confirmation', r.ok, r);

  console.log('roles');
  r = await admin('roles-list', {}, token);
  check('built-in admin and teacher roles', r.admin_roles?.length === 5 && r.teacher_roles?.length === 3, r);
  const subjectRole = r.teacher_roles.find(x => x.name === 'Subject Teacher');
  const officeRole = r.admin_roles.find(x => x.name === 'Office Staff');
  r = await admin('role-save', { kind: 'admin', name: 'Exams Office', permissions: ['reports', 'data'] }, token);
  check('create an admin role', r.ok, r);
  const examsRole = r.id;
  r = await admin('role-save', { kind: 'admin', name: 'Bad', permissions: ['everything'] }, token);
  check('unknown permission refused', code(r) === 'invalid_input', r);
  r = await admin('role-save', { kind: 'teacher', name: 'Lab Assistant', features: ['students_manage'], all_classes: false }, token);
  check('teacher role: managing implies viewing', r.ok && (await q(`select features from nexora_admin.teacher_roles where name = 'Lab Assistant'`))[0].features.includes('students_view'), r);

  console.log('teachers: own login, private students');
  const accessCode = 'ABCD-EFGH-JKLM';
  r = await admin('teacher-save', { full_name: 'Sunita Rao', subjects: 'Maths, Physics', classes: ['Class 8'], login_code: 'TCH-SUNI-0001', access_code: accessCode, access_code_hash: hash(accessCode) }, token);
  check('add teacher with login code and password', r.ok && r.login_code === 'TCH-SUNI-0001', r);
  const sunitaId = r.id;
  r = await admin('teacher-codes', { id: sunitaId }, token);
  check('principal can see the login code and password again', r.login_code === 'TCH-SUNI-0001' && r.password === accessCode, r);
  check('viewing the password is audited', (await q(`select count(*)::int n from nexora_admin.audit_log where action = 'teacher.view_codes'`))[0].n === 1);
  r = await admin('teacher-save', { full_name: 'Bad', login_code: 'TCH-BAD-0001', access_code: 'short', access_code_hash: hash('short') }, token);
  check('too-short teacher password refused', code(r) === 'invalid_input', r);
  r = await post('/api/auth/login', { email: 'tch-suni-0001@teachers.nexora.local', password: accessCode });
  check('teacher signs in through the existing server (password route)', r.status === 200 && r.body.user.app_metadata.role === 'teacher', r);
  const sunitaToken = r.body.access_token;
  r = await post('/api/rpc/nexora_my_teacher_access', {}, sunitaToken);
  check('teacher portal: individual, not limited', r.body.data.individual === true && r.body.data.limited === false, r.body);
  r = await post('/api/db/query', { table: 'students', action: 'select', columns: 'student_code' }, sunitaToken);
  check('a new teacher sees none of the school\'s students', r.status === 200 && r.body.data.length === 0, r.body);
  r = await post('/api/rpc/nexora_teacher_add_student', { p_student_name: 'Private Pupil', p_class_name: 'Class 8', p_password_hash: hash('private-pass-1'), p_card_uid: 'BEEF0001' }, sunitaToken);
  check('teacher adds a student with login and card', r.status === 200 && /^CLASS8-\d{4}$/.test(r.body.data.student?.student_code) && r.body.data.card_uid === 'BEEF0001', r.body);
  const privateCode = r.body.data.student.student_code;
  const privateId = r.body.data.student.id;
  r = await post('/api/rpc/nexora_teacher_add_student', { p_student_name: 'Card Thief', p_class_name: 'Class 8', p_password_hash: hash('private-pass-1'), p_card_uid: 'BEEF0001' }, sunitaToken);
  check('a card in use is refused', /already belongs/.test(r.body.data?.error || ''), r.body);
  r = await post('/api/auth/login', { email: privateCode.toLowerCase() + '@students.pulse.app', password: 'private-pass-1' });
  check('the new student can sign in', r.status === 200, r);
  r = await post('/api/db/query', { table: 'students', action: 'select', columns: 'student_code' }, sunitaToken);
  check('the teacher sees only their own student', r.body.data.length === 1 && r.body.data[0].student_code === privateCode, r.body);
  r = await post('/api/db/query', { table: 'student_marks', action: 'insert', values: { student_id: privateId, exam_name: 'Quiz', subject: 'Maths', marks_obtained: 8, marks_total: 10, assessed_on: '2026-01-05' } }, sunitaToken);
  check('teacher adds marks for their student', r.status === 200, r);
  const raviId = (await q(`select id from public.students where student_code = 'C9-001'`))[0].id;
  r = await post('/api/db/query', { table: 'student_marks', action: 'insert', values: { student_id: raviId, exam_name: 'Quiz', subject: 'Maths', marks_obtained: 8, marks_total: 10, assessed_on: '2026-01-05' } }, sunitaToken);
  check('but not for another teacher\'s or the school\'s students', r.status >= 400, r);
  r = await post('/api/db/query', { table: 'attendance_records', action: 'insert', values: { student_code: privateCode, attendance_date: '2026-01-05', status: 'Present' } }, sunitaToken);
  check('teacher marks attendance for their student', r.status === 200, r);
  r = await post('/api/auth/teacher-login', { login_code: 'LOGIN-CODE', access_code: 'ACCESS-CODE' }, null, { 'X-Forwarded-For': '203.0.113.10' });
  const sharedToken = r.body.access_token;
  r = await post('/api/db/query', { table: 'students', action: 'select', columns: 'student_code' }, sharedToken);
  check('shared teacher login sees the school\'s students but not private ones', r.status === 200 && r.body.data.length === (await q('select count(*)::int n from public.students'))[0].n - 1
    && !r.body.data.some(s => s.student_code === privateCode), r.body);
  r = await post('/api/db/query', { table: 'students', action: 'select', columns: 'id' }, studentToken);
  check('students are unaffected', r.status === 200 && r.body.data.length === 1, r.body);
  r = await admin('students-list', {}, token);
  check('the principal sees every student, private ones too', r.students?.some(s => s.student_code === privateCode), r);
  r = await admin('teachers-list', {}, token);
  check('teacher list with activity', r.teachers?.[0]?.last_sign_in_at && r.teachers[0].marks === 1, r);
  r = await admin('teacher-active', { id: sunitaId, active: false }, token);
  r = await post('/api/auth/login', { email: 'tch-suni-0001@teachers.nexora.local', password: accessCode });
  check('deactivated teacher cannot sign in', r.status !== 200, r);
  await admin('teacher-active', { id: sunitaId, active: true }, token);
  await q(`update nexora_admin.sessions set step_up_at = now()`);
  r = await admin('teacher-reset-code', { id: sunitaId, access_code: 'NEWC-ODEN-EWCO', access_code_hash: hash('NEWC-ODEN-EWCO') }, token);
  check('reset access code', r.ok, r);
  r = await post('/api/auth/login', { email: 'tch-suni-0001@teachers.nexora.local', password: 'NEWC-ODEN-EWCO' });
  check('teacher signs in with the new code', r.status === 200, r);

  console.log('parents');
  const ashaId = (await q(`select id from public.students where student_code = 'C8-001'`))[0].id;
  r = await admin('parent-save', { full_name: 'Kiran Rao', phone: '+91 90000 11111', children: [{ student_id: ashaId, relationship: 'Mother' }, { student_id: raviId }] }, token);
  check('add parent linked to two children', r.ok, r);
  const parentId = r.id;
  r = await post('/api/rpc/nexora_school_content', { p_student_code: 'C8-001' });
  check('parent content by student code (anonymous)', r.status === 200 && Array.isArray(r.body.data.announcements) && r.body.data.closed === false, r.body);
  r = await admin('parents-list', { search: 'asha' }, token);
  check('find parent by child name, with last visit', r.parents?.length === 1 && r.parents[0].children.length === 2 && r.parents[0].last_portal_visit, r);
  r = await admin('parent-activity', { id: parentId }, token);
  check('parent portal activity', r.activity?.length === 1, r);
  await post('/api/rpc/nexora_school_content', { p_student_code: 'NOPE-404' });
  r = await admin('parent-requests', {}, token);
  check('parent requests list, newest first, with student', r.requests?.length >= 2 && r.requests[0].student_code === 'NOPE-404' && !r.requests[0].success
    && r.requests.some(x => x.success && x.student_name) && r.today >= 2 && r.failed_today >= 1 && r.children_today >= 1, r);
  r = await admin('parent-requests', { search: 'C8-001' }, token);
  check('parent requests search', r.requests?.length >= 1 && r.requests.every(x => x.student_code === 'C8-001'), r);
  r = await admin('parent-requests', {}, 'not-a-session');
  check('parent requests need a session', !!r.error || code(r), r);

  console.log('attendance and RFID');
  const today = (await q(`select (now() at time zone 'Asia/Kolkata')::date::text as d`))[0].d;
  r = await admin('attendance-correct', { student_code: 'C9-001', date: today, status: 'Present', is_late: true }, token);
  check('correction needs a reason', code(r) === 'invalid_input', r);
  r = await admin('attendance-correct', { student_code: 'C9-001', date: today, status: 'Present', is_late: true, reason: 'Arrived with parent' }, token);
  check('add a missing record', r.ok, r);
  r = await admin('attendance-correct', { student_code: 'C8-001', date: today, status: 'Leave', reason: 'Medical leave letter' }, token);
  const corrected = (await q(`select details from nexora_admin.audit_log where action = 'attendance.correct' order by id desc limit 1`))[0].details;
  check('audit keeps before, after and reason', corrected.before.status === 'Present' && corrected.after.status === 'Leave' && corrected.reason === 'Medical leave letter', corrected);
  r = await admin('attendance-records', { date: today }, token);
  check('day register lists every student', r.records?.length >= 3 && r.records.some(x => x.student_code === 'C9-001' && x.is_late), r);
  r = await admin('attendance-overview', {}, token);
  check('attendance overview', r.totals?.present >= 1 && r.by_class.length >= 2, r);
  r = await admin('card-assign', { student_id: raviId, card_uid: '0A0B0C0D' }, token);
  check('assign card', r.ok, r);
  r = await admin('card-assign', { student_id: ashaId, card_uid: '0A0B0C0D' }, token);
  check('duplicate card refused', code(r) === 'card_in_use', r);
  r = await admin('rfid-overview', {}, token);
  check('RFID overview', r.cards?.some(c => c.card_uid === '0A0B0C0D'), r);

  console.log('announcements, resources and notices');
  r = await admin('announcement-save', { title: 'Sports day', body: 'Friday, 9 am.', audience: ['students', 'parents'], published: true }, token);
  check('publish announcement', r.ok, r);
  await admin('announcement-save', { title: 'Staff meeting', body: 'Monday 3 pm.', audience: ['teachers'], published: true }, token);
  await admin('announcement-save', { title: 'Draft', body: 'Not yet.', audience: ['students'], published: false }, token);
  r = await post('/api/rpc/nexora_school_content', {}, studentToken);
  check('student sees only published student items', r.body.data.announcements.map(a => a.title).join() === 'Sports day', r.body);
  r = await post('/api/rpc/nexora_school_content', {}, sunitaToken);
  check('teacher sees teacher items', r.body.data.announcements.some(a => a.title === 'Staff meeting') && !r.body.data.announcements.some(a => a.title === 'Sports day'), r.body);
  r = await post('/api/rpc/nexora_school_content', { p_student_code: 'C8-001' });
  check('parent receives parent items', r.body.data.announcements.map(a => a.title).join() === 'Sports day', r.body);
  const pdf = Buffer.from('%PDF-1.4 test file').toString('base64');
  r = await admin('resource-save', { kind: 'file', title: 'Term calendar', audience: ['students', 'parents'], published: true, file_name: 'calendar.pdf', mime_type: 'application/pdf', file_data: pdf }, token);
  check('upload a file', r.ok, r);
  const fileId = r.id;
  r = await admin('resource-save', { kind: 'file', title: 'Bad', audience: ['students'], file_name: 'x.exe', mime_type: 'application/x-msdownload', file_data: pdf }, token);
  check('executables refused', code(r) === 'invalid_input', r);
  r = await admin('resource-save', { kind: 'link', title: 'Bad link', audience: ['students'], url: 'javascript:alert(1)' }, token);
  check('non-https links refused', code(r) === 'invalid_input', r);
  await admin('resource-save', { kind: 'note', title: 'Class 9 note', body: 'Bring atlas.', audience: ['students'], class_name: 'Class 9', published: true }, token);
  r = await post('/api/rpc/nexora_school_content', {}, studentToken);
  check('class-targeted note hidden from other classes', r.body.data.resources.map(x => x.title).join() === 'Term calendar', r.body);
  r = await post('/api/rpc/nexora_resource_file', { p_id: fileId }, studentToken);
  check('student downloads the file', Buffer.from(r.body.data.data, 'base64').toString() === '%PDF-1.4 test file', r.body);
  r = await post('/api/rpc/nexora_resource_file', { p_id: fileId, p_student_code: 'C8-001' });
  check('parent downloads with the student code', r.body.data.file_name === 'calendar.pdf', r.body);
  r = await post('/api/rpc/nexora_resource_file', { p_id: fileId }, sunitaToken);
  check('file not addressed to teachers is refused', !!r.body.data.error, r.body);
  r = await admin('notify-send', { title: 'Holiday', message: 'School closed Monday', audience: 'all' }, token);
  check('notice posted', r.ok && r.status === 'posted', r);
  r = await post('/api/rpc/nexora_school_content', {}, sunitaToken);
  check('notice reaches teachers as a pinned item', r.body.data.announcements[0]?.title === '🔔 Holiday' && r.body.data.announcements[0].pinned, r.body);
  r = await admin('notify-history', {}, token);
  check('notice history', r.history?.length === 1, r);

  console.log('assignments, student announcements, classes, RFID list');
  const [hw] = await q(`insert into public.assignments (title, subject, due_date, target_code) values ('Fractions worksheet', 'Maths', current_date + 1, 'CLASS:Class 8') returning id`);
  await q(`insert into public.student_updates (student_code, assignment_id, status) values ('C8-001', $1, 'Completed')`, [hw.id]);
  r = await admin('assignments-list', { class_name: 'Class 8' }, token);
  const listed = r.assignments?.find(a => a.id === hw.id);
  check('assignments with submitted counts', listed && listed.students === 2 && listed.submitted === 1, r);
  r = await admin('assignment-detail', { id: hw.id }, token);
  const pendingCodes = r.students?.filter(s => s.status !== 'Completed').map(s => s.student_code);
  check('submission per student', r.students?.length === 2 && r.students.find(s => s.student_code === 'C8-001').status === 'Completed' && pendingCodes.join() === privateCode, r);
  r = await admin('announcement-save', { title: 'Please submit', body: 'Fractions worksheet is due.', audience: ['students'], class_names: ['Class 8'], student_codes: pendingCodes, published: true }, token);
  check('announcement to chosen students', r.ok, r);
  r = await post('/api/auth/login', { email: privateCode.toLowerCase() + '@students.pulse.app', password: 'private-pass-1' });
  const privateToken = r.body.access_token;
  r = await post('/api/rpc/nexora_school_content', {}, privateToken);
  check('the chosen student sees it', r.body.data.announcements.some(a => a.title === 'Please submit'), r.body);
  r = await post('/api/rpc/nexora_school_content', {}, studentToken);
  check('a student who submitted does not', !r.body.data.announcements.some(a => a.title === 'Please submit'), r.body);
  r = await admin('announcement-save', { title: 'X', body: 'Y', audience: ['students'], student_codes: ['NOPE-0000'], published: true }, token);
  check('unknown student refused', code(r) === 'invalid_input', r);
  await admin('announcement-save', { title: 'Class 9 and 10 staff', body: 'Meeting.', audience: ['teachers', 'parents'], class_names: ['Class 9', 'Class 10'], published: true }, token);
  r = await post('/api/rpc/nexora_school_content', {}, sunitaToken);
  check('teacher of other classes does not get a class announcement', !r.body.data.announcements.some(a => a.title === 'Class 9 and 10 staff'), r.body);
  r = await post('/api/rpc/nexora_school_content', {}, sharedToken);
  check('shared teacher login gets it', r.body.data.announcements.some(a => a.title === 'Class 9 and 10 staff'), r.body);
  r = await post('/api/rpc/nexora_school_content', { p_student_code: 'C9-001' });
  check('parents of a chosen class get it', r.body.data.announcements.some(a => a.title === 'Class 9 and 10 staff'), r.body);
  r = await post('/api/rpc/nexora_school_content', { p_student_code: 'C8-001' });
  check('parents of other classes do not', !r.body.data.announcements.some(a => a.title === 'Class 9 and 10 staff'), r.body);
  await q(`insert into public.attendance_records (student_code, attendance_date, status, source, scanned_at, is_late) values ($1, (now() at time zone 'Asia/Kolkata')::date, 'Present', 'rfid', now(), true)`, [privateCode]);
  r = await admin('rfid-present', {}, token);
  check('RFID present list for today', r.present?.some(p => p.student_code === privateCode && p.is_late) && r.total >= 3 && r.classes.includes('Class 8'), r);
  r = await admin('rfid-present', { class_name: 'Class 9' }, token);
  check('RFID list by class', r.present?.every(p => p.class_name === 'Class 9'), r);
  r = await admin('rfid-present', { date: '2026-01-05' }, token);
  check('RFID list for another day', r.date === '2026-01-05' && r.present.length === 0, r);

  console.log('portal switches');
  await admin('settings-save', { key: 'portal', value: { parent_code_access: true, parent_show_attendance: false, parent_show_homework: true, parent_show_timetable: true, parent_show_teacher_notes: false } }, token);
  r = await post('/api/rpc/nexora_school_content', { p_student_code: 'C8-001' });
  check('parent switches reach the parent portal', r.body.data.hidden.includes('attendance') && r.body.data.hidden.includes('teacher_notes'), r.body);
  await admin('settings-save', { key: 'portal', value: { parent_code_access: false } }, token);
  r = await post('/api/rpc/nexora_school_content', { p_student_code: 'C8-001' });
  check('parent access can be closed', r.body.data.closed === true, r.body);
  await admin('settings-save', { key: 'portal', value: { parent_code_access: true, parent_show_attendance: true, parent_show_homework: true, parent_show_timetable: true, parent_show_teacher_notes: true } }, token);

  console.log('reports and data explorer');
  for (const kind of ['students', 'teachers', 'parents', 'attendance', 'class_attendance', 'monthly', 'activity']) {
    r = await admin('report', { kind }, token);
    check(`report: ${kind}`, Array.isArray(r.rows) && r.rows.length > 0, r);
  }
  for (const dataset of ['students', 'attendance', 'rfid_taps', 'marks', 'homework', 'homework_status', 'exams', 'timetable', 'teachers', 'parents', 'announcements', 'audit']) {
    r = await admin('explore', { dataset }, token);
    check(`explore: ${dataset}`, Array.isArray(r.rows) && typeof r.total === 'number', r);
  }
  r = await admin('explore', { dataset: 'students', search: 'asha', class_name: 'Class 8', limit: 1 }, token);
  check('explorer filters and pages', r.total === 1 && r.rows[0].student_name === 'Asha Rao', r);
  check('explorer keeps the column order', r.columns?.slice(0, 3).join() === 'student_code,student_name,class_name', r.columns);
  r = await admin('report', { kind: 'class_attendance' }, token);
  check('reports keep the column order', r.columns?.[0] === 'class_name' && r.columns.at(-1) === 'attendance_rate', r.columns);
  r = await admin('explore', { dataset: 'pg_shadow' }, token);
  check('unknown data set refused', code(r) === 'invalid_input', r);
  r = await admin('explore', { dataset: 'students', search: "'; drop table public.students; --" }, token);
  check('explorer search is a value, never SQL', Array.isArray(r.rows) && (await q('select count(*)::int n from public.students'))[0].n > 0, r);

  console.log('administrators with roles');
  await q(`update nexora_admin.sessions set step_up_at = now()`);
  r = await admin('admin-save', { display_name: 'Office Manager', role_id: officeRole.id }, token);
  check('primary adds an administrator with a role (codes shown once)', r.ok && /^ADM-/.test(r.login_code) && r.secret_code, r);
  const office = r;
  r = await signIn(SCHOOL_CODE, office.login_code, office.secret_code);
  check('new administrator signs in with the role', r.token && r.admin.role === 'Office Staff' && !r.admin.is_primary, r);
  const officeToken = r.token;
  r = await admin('students-list', {}, officeToken);
  check('role: allowed section', Array.isArray(r.students), r);
  r = await admin('teachers-list', {}, officeToken);
  check('role: other sections refused', code(r) === 'forbidden', r);
  r = await admin('role-save', { kind: 'admin', name: 'Sneaky', permissions: ['security'] }, officeToken);
  check('only the primary manages roles', code(r) === 'forbidden', r);
  r = await admin('admin-save', { id: office.id, display_name: 'Office Manager', role_id: examsRole }, token);
  r = await admin('students-list', {}, officeToken);
  check('role change applies to the live session', code(r) === 'forbidden', r);
  r = await admin('role-delete', { kind: 'admin', id: examsRole }, token);
  check('a role in use cannot be deleted', code(r) === 'conflict', r);
  r = await admin('admin-active', { id: office.id, active: false }, token);
  r = await admin('report', { kind: 'students' }, officeToken);
  check('deactivating an admin ends their sessions', code(r) === 'admin_session_expired' || code(r) === 'admin_session_required', r);

  console.log('security, settings, backup');
  r = await admin('security-log', { kind: 'failed' }, token);
  check('security log filters failures', r.events?.length >= 5 && r.events.every(e => e.kind.startsWith('failed')), r);
  r = await admin('audit-log', { search: 'Sports day' }, token);
  check('audit log search', r.entries?.length === 1 && r.entries[0].actor_name === 'Principal', r);
  r = await admin('settings-save', { key: 'school', value: { name: 'Green Valley School', website: 'http://insecure' } }, token);
  check('settings are validated', code(r) === 'invalid_input', r);
  await admin('settings-save', { key: 'school', value: { name: 'Green Valley School' } }, token);
  r = await admin('session', {}, token);
  check('school name saved', r.school_name === 'Green Valley School', r);
  r = await admin('class-save', { name: 'Class 9A', rename_from: 'Class 9', grade: '9', division: 'A' }, token);
  check('rename a class moves its students', r.ok && (await q(`select count(*)::int as n from public.students where class_name = 'Class 9A'`))[0].n >= 1, r);
  r = await admin('class-delete', { name: 'Class 9A' }, token);
  check('class with students cannot be deleted', code(r) === 'conflict', r);
  r = await admin('export-backup', {}, token);
  check('backup export', r.format === 'nexora-backup-1' && r.students.length >= 3 && !JSON.stringify(r).includes('sha256i$') && !JSON.stringify(r).includes('$2a$'), Object.keys(r || {}));

  console.log('session expiry and logout');
  await q(`update nexora_admin.sessions set last_seen_at = now() - interval '2 hours'`);
  r = await admin('dashboard', {}, token);
  check('idle session expires', code(r) === 'admin_session_expired', r);
  r = await signIn(SCHOOL_CODE, LOGIN_CODE, SECRET_CODE);
  const token2 = r.token;
  r = await admin('logout', {}, token2);
  check('logout', r.ok, r);
  r = await admin('dashboard', {}, token2);
  check('token unusable after logout', code(r) === 'admin_session_required', r);

  console.log('flood protection');
  await q(`insert into nexora_admin.security_events (kind) select 'failed_school_code' from generate_series(1, 30)`);
  r = await admin('auth-school', { school_code: SCHOOL_CODE });
  check('many failures in a minute pause sign-in', code(r) === 'too_many_attempts', r);

  check('server logged no unexpected errors', server.errors.length === 0, server.errors);
} finally {
  await server.close();
}
finish('ADMIN DB');

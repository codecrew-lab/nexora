// Principal Hub test: the real server (POST /api/principal/*) on PGlite with
// every migration applied. Covers sign-in and sessions, teachers and their
// sign-in, students, parents, attendance corrections and the audit trail,
// RFID, academics, examinations, timetable, announcements, reports, settings
// and permission enforcement.
//   cd tests && npm install && npm run test:principal
import { createChecker, createDatabase, startServer } from './support.mjs';
import { setupPrincipal } from '../server/scripts/principal.js';

const { check, finish } = createChecker();
const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;

// The principal's codes, made the way `npm run principal:setup` makes them.
const printed = await setupPrincipal((sql, params) => db.query(sql, params), { name: 'Mrs Rao' });
const codes = Object.fromEntries(printed.map(([label, value]) => [label.split(' ')[1] === 'login' ? 'login' : label.split(' ')[1] === 'secret' ? 'secret' : label.split(' ')[0].toLowerCase(), value]));
const SCHOOL = printed.find(([l]) => l.startsWith('School'))[1];
const LOGIN = printed.find(([l]) => l.includes('login code'))[1];
const SECRET = printed.find(([l]) => l.includes('secret code'))[1];
void codes;

await db.exec(`
  insert into nexora_admin.classes (name, grade, division) values ('Class 8', '8', 'A'), ('Class 9', '9', 'A');
  insert into public.students (student_code, student_name, class_name) values
    ('C8-001', 'Asha Rao', 'Class 8'), ('C8-002', 'Vikram Shah', 'Class 8'), ('C9-001', 'Meera Iyer', 'Class 9');
  insert into public.student_rfid_cards (student_id, card_uid) values (1, 'AABBCCDD');
`);

const server = await startServer(db);
const post = async (path, body = {}, token) => {
  const response = await fetch(server.url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status, body: json };
};
let TOKEN = null;
const hub = (action, body = {}) => post('/api/principal/' + action, body, TOKEN);

try {
  console.log('principal sign-in');
  let r = await post('/api/principal/login', { school_code: SCHOOL, login_code: LOGIN, secret_code: 'WRONG-SECRET' });
  const wrongMessage = r.body?.error?.message;
  check('wrong secret code refused', r.status === 401 && r.body.error.code === 'invalid_credentials', r);
  r = await post('/api/principal/login', { school_code: 'NOT-THE-SCHOOL', login_code: LOGIN, secret_code: SECRET });
  check('wrong school code: same answer', r.status === 401 && r.body.error.message === wrongMessage, r);
  r = await post('/api/principal/login', { school_code: SCHOOL, login_code: 'PRN-NOPE-NOPE', secret_code: SECRET });
  check('wrong login code: same answer', r.status === 401 && r.body.error.message === wrongMessage, r);
  check('the message does not name a code', !/school code is|login code is|secret code is/i.test(wrongMessage), wrongMessage);
  r = await post('/api/principal/login', { school_code: SCHOOL.toLowerCase(), login_code: LOGIN, secret_code: SECRET });
  check('correct codes sign in', r.status === 200 && /^[0-9a-f]{64}$/.test(r.body.token) && r.body.admin.display_name === 'Mrs Rao', r);
  TOKEN = r.body.token;
  check('failed attempts were logged', (await q("select count(*)::int as n from nexora_admin.security_events where kind = 'failed_principal_sign_in'"))[0].n === 3);
  check('no plaintext codes stored', (await q("select count(*)::int as n from nexora_admin.accounts where secret_code_hash like '%' || $1 || '%'", [SECRET]))[0].n === 0);

  r = await post('/api/principal/dashboard', {});
  check('no token: 401', r.status === 401 && r.body.error.code === 'admin_session_required', r);
  r = await post('/api/principal/dashboard', {}, 'a'.repeat(64));
  check('unknown token: 401', r.status === 401, r);
  r = await post('/api/rpc/nexora_admin_api', { p_action: 'dashboard', p_token: TOKEN });
  check('the database entry point is not reachable from the browser API', r.status === 404, r);
  r = await hub('session');
  check('session', r.status === 200 && r.body.admin.is_primary === true && r.body.expires_at > Date.now(), r);

  console.log('dashboard and lookups');
  r = await hub('dashboard');
  check('dashboard counts', r.status === 200 && r.body.counts.students === 3 && r.body.today.students === 3 && Array.isArray(r.body.week) && r.body.week.length === 7, r.body?.error || r.body?.counts);
  check('dashboard charts', Array.isArray(r.body.by_class) && Array.isArray(r.body.weeks) && Array.isArray(r.body.hourly) && Array.isArray(r.body.subjects));
  r = await hub('lookups');
  check('lookups', r.status === 200 && r.body.classes.includes('Class 8') && r.body.classes.includes('Class 9'), r.body);

  console.log('teachers');
  r = await hub('teacher-save', { full_name: 'Anita Desai', phone: '+91 98765 43210', subjects: ['Maths', 'Science'], classes: ['Class 8'],
    responsibilities: 'Maths department head', generate_access_code: true });
  check('teacher created with generated codes', r.status === 200 && /^TCH-/.test(r.body.credentials?.teacher_code) && /^TL-/.test(r.body.credentials?.login_code)
    && /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(r.body.credentials?.access_code), r.body);
  const anita = { id: r.body.id, ...r.body.credentials };
  r = await hub('teacher-save', { full_name: 'Ravi Kumar', teacher_code: 'T-100', login_code: 'RAVI-LOGIN', access_code: 'ravi-secret-1', subjects: 'English', classes: 'Class 9' });
  check('teacher created with chosen codes', r.status === 200 && r.body.credentials.access_code === 'RAVI-SECRET-1' && r.body.credentials.login_code === 'RAVI-LOGIN', r.body);
  const ravi = { id: r.body.id, ...r.body.credentials };
  r = await hub('teacher-save', { full_name: 'Someone Else', teacher_code: 'T-100', login_code: 'OTHER-LOGIN', access_code: 'other-secret-1' });
  check('duplicate teacher code refused', r.status === 409 && /T-100/.test(r.body.error.message), r.body);
  r = await hub('teacher-save', { full_name: 'Someone Else', teacher_code: 'T-101', login_code: 'RAVI-LOGIN', access_code: 'other-secret-1' });
  check('duplicate login code refused', r.status === 409, r.body);
  r = await hub('teacher-save', { full_name: 'Ravi Kumar', teacher_code: 'T-102', login_code: 'RAVI-TWO', access_code: 'other-secret-1' });
  check('duplicate teacher (same name) refused', r.status === 409 && r.body.error.code === 'duplicate_teacher', r.body);
  r = await hub('teacher-save', { full_name: 'Bad Class', classes: ['Class 42'] });
  check('unknown class refused', r.status === 400 && /Class 42/.test(r.body.error.message), r.body);
  r = await hub('teacher-save', { full_name: 'Short Code', access_code: 'abc' });
  check('weak access code refused', r.status === 400, r.body);
  r = await hub('teachers-list');
  const listed = r.body.teachers?.find(t => t.id === ravi.id);
  check('principal can always view login and access codes', listed?.login_code === 'RAVI-LOGIN' && listed?.access_code === 'RAVI-SECRET-1', listed);
  check('teacher access code stored hashed for sign-in', (await q('select access_code_hash like $1 as ok from nexora_admin.teachers where id = $2', ['$2%', ravi.id]))[0].ok);
  r = await hub('teachers-list', { search: 'anita' });
  check('teacher search', r.body.teachers.length === 1 && r.body.teachers[0].students === 2, r.body.teachers);

  r = await post('/api/auth/teacher-login', { login_code: anita.login_code, access_code: anita.access_code.toLowerCase() });
  check('teacher signs in with login code + access code', r.status === 200 && r.body.user.app_metadata.role === 'teacher' && r.body.user.user_metadata.display_name === 'Anita Desai', r.body);
  let anitaSession = r.body;
  r = await post('/api/auth/login', { email: anita.login_code.toLowerCase() + '@teachers.nexora.local', password: anita.access_code });
  check('the portal\'s password sign-in path still works too', r.status === 200, r.body);
  r = await post('/api/auth/teacher-login', { login_code: anita.login_code, access_code: 'WRONG-CODE-1' });
  check('wrong teacher access code refused', r.status === 401, r.body);
  r = await post('/api/auth/teacher-login', { login_code: 'LOGIN-CODE', access_code: 'ACCESS-CODE' });
  check('shared teacher codes still work', r.status === 200 && r.body.user.email === 'teacher@auraway.app', r.body);
  check('teacher sign-ins are logged', (await q('select count(*)::int as n from nexora_admin.teacher_sign_ins where teacher_id = $1 and success', [anita.id]))[0].n === 2);

  r = await hub('teacher-get', { id: anita.id });
  check('teacher profile', r.status === 200 && r.body.teacher.access_code === anita.access_code && r.body.students.length === 2 && r.body.sign_ins.length >= 2
    && r.body.history.some(h => h.action === 'teacher.create'), r.body.error || r.body.teacher);
  r = await hub('teacher-save', { id: anita.id, full_name: 'Anita Desai', teacher_code: anita.teacher_code, subjects: ['Maths'], classes: ['Class 8', 'Class 9'], responsibilities: 'Exams coordinator' });
  check('teacher edited', r.status === 200, r.body);
  check('edit audited with changes', (await q("select details from nexora_admin.audit_log where action = 'teacher.update' order by id desc limit 1"))[0].details.classes?.to?.length === 2);

  r = await fetch(server.url + '/api/db/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + anitaSession.access_token },
    body: JSON.stringify({ table: 'students', action: 'select', columns: 'student_code' }) });
  check('active teacher can read students', r.status === 200);
  r = await hub('teacher-status', { id: anita.id, status: 'suspended' });
  check('suspension needs a reason', r.status === 400, r.body);
  r = await hub('teacher-status', { id: anita.id, status: 'suspended', reason: 'Investigation' });
  check('teacher suspended, sessions ended', r.status === 200 && r.body.sessions_ended >= 1, r.body);
  r = await fetch(server.url + '/api/db/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + anitaSession.access_token },
    body: JSON.stringify({ table: 'students', action: 'select', columns: 'student_code' }) });
  check('suspended teacher\'s open token stops working at once', r.status === 401 && (await r.json()).error.code === 'session_revoked');
  r = await post('/api/auth/refresh', { refresh_token: anitaSession.refresh_token });
  check('suspended teacher cannot refresh', r.status === 401);
  r = await post('/api/auth/teacher-login', { login_code: anita.login_code, access_code: anita.access_code });
  check('suspended teacher cannot sign in', r.status === 403 && r.body.error.code === 'account_disabled', r.body);
  r = await post('/api/auth/login', { email: anita.login_code.toLowerCase() + '@teachers.nexora.local', password: anita.access_code });
  check('nor through the password path', r.status === 400, r.body);
  r = await hub('teacher-status', { id: anita.id, status: 'active' });
  r = await post('/api/auth/teacher-login', { login_code: anita.login_code, access_code: anita.access_code });
  check('reactivated teacher signs in', r.status === 200, r.body);
  anitaSession = r.body;

  r = await hub('teacher-credentials', { id: anita.id, generate_access_code: true });
  check('credentials reset', r.status === 200 && r.body.credentials.access_code && r.body.credentials.access_code !== anita.access_code, r.body);
  const newAccess = r.body.credentials.access_code;
  r = await post('/api/auth/teacher-login', { login_code: anita.login_code, access_code: anita.access_code });
  check('old access code no longer works', r.status === 401, r.body);
  r = await post('/api/auth/teacher-login', { login_code: anita.login_code, access_code: newAccess });
  check('new access code works', r.status === 200, r.body);
  r = await post('/api/auth/refresh', { refresh_token: anitaSession.refresh_token });
  check('reset ended the old session', r.status === 401);
  r = await hub('teacher-credentials', { id: ravi.id, login_code: 'RAVI-NEW', access_code: 'ravi-new-secret' });
  r = await post('/api/auth/teacher-login', { login_code: 'RAVI-NEW', access_code: 'ravi-new-secret' });
  check('new login code works', r.status === 200, r.body);
  r = await post('/api/auth/login', { email: 'ravi-new@teachers.nexora.local', password: 'RAVI-NEW-SECRET' });
  check('password path follows the new login code', r.status === 200, r.body);

  console.log('students');
  r = await hub('student-save', { student_name: 'Kiran Patel', class_name: 'Class 9', guardian_name: 'Mr Patel', guardian_phone: '+91 90000 00000', generate_password: true, card_uid: '11223344' });
  check('student created with a generated password and card', r.status === 200 && r.body.student.student_code.startsWith('CLASS9-') && r.body.credentials?.password?.length >= 10, r.body);
  const kiran = r.body.student;
  const kiranPassword = r.body.credentials.password;
  r = await post('/api/auth/login', { email: kiran.student_code.toLowerCase() + '@students.pulse.app', password: kiranPassword });
  check('new student signs in', r.status === 200 && r.body.user.app_metadata.role === 'student', r.body);
  const kiranSession = r.body;
  r = await hub('student-save', { student_name: 'Dup', class_name: 'Class 9', student_code: 'C8-001' });
  check('duplicate student code refused', r.status === 409 || r.status === 400, r.body);
  r = await hub('student-password', { id: kiran.id, password: 'short' });
  check('short password refused', r.status === 400, r.body);
  r = await hub('students-list', { class_name: 'Class 9' });
  check('students list', r.status === 200 && r.body.students.length === 2 && r.body.students.find(s => s.id === kiran.id)?.card_uid === '11223344', r.body.error || r.body.students);
  r = await hub('student-get', { id: kiran.id });
  check('student profile', r.status === 200 && r.body.account.last_sign_in_at && r.body.cards.length === 1, r.body.error || r.body.account);
  r = await hub('student-archive', { id: kiran.id });
  check('archive needs a reason', r.status === 400, r.body);
  r = await hub('student-archive', { id: kiran.id, reason: 'Left the school' });
  check('student archived', r.status === 200, r.body);
  r = await post('/api/auth/login', { email: kiran.student_code.toLowerCase() + '@students.pulse.app', password: kiranPassword });
  check('archived student cannot sign in', r.status === 400, r.body);
  r = await post('/api/auth/refresh', { refresh_token: kiranSession.refresh_token });
  check('archived student session ended', r.status === 401);
  check('archived student card switched off', !(await q("select active from public.student_rfid_cards where card_uid = '11223344'"))[0].active);
  r = await post('/api/auth/teacher-login', { login_code: 'LOGIN-CODE', access_code: 'ACCESS-CODE' });
  const sharedTeacher = r.body;
  r = await fetch(server.url + '/api/db/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sharedTeacher.access_token },
    body: JSON.stringify({ table: 'students', action: 'select', columns: 'student_code' }) });
  const visible = (await r.json()).data.map(s => s.student_code);
  check('archived student hidden from the teacher portal', visible.length === 3 && !visible.includes(kiran.student_code), visible);
  r = await hub('students-list', { status: 'archived' });
  check('archived list', r.body.students.length === 1, r.body);
  r = await hub('student-restore', { id: kiran.id });
  r = await post('/api/auth/login', { email: kiran.student_code.toLowerCase() + '@students.pulse.app', password: kiranPassword });
  check('restored student signs in again', r.status === 200, r.body);
  r = await hub('students-bulk', { ids: [kiran.id], op: 'move', class_name: 'Class 8' });
  check('bulk move', r.status === 200 && r.body.done === 1, r.body);
  r = await hub('students-bulk', { ids: [kiran.id], op: 'move', class_name: 'Nope' });
  check('bulk move to an unknown class refused', r.status === 400, r.body);

  console.log('parents');
  r = await hub('parent-save', { full_name: 'Sunita Rao', phone: '+91 91111 11111', children: [{ student_id: 1, relationship: 'Mother' }, { student_id: 2, relationship: 'Guardian' }] });
  check('parent with two children', r.status === 200, r.body);
  const parentId = r.body.id;
  r = await post('/api/functions/parent-report', { student_code: 'C8-001' });
  check('parent report works', r.body.success === true && Array.isArray(r.body.requests), r.body);
  r = await hub('parent-access', { parent_id: parentId, enabled: false });
  check('pausing needs a reason', r.status === 400, r.body);
  r = await hub('parent-access', { parent_id: parentId, enabled: false, reason: 'Custody dispute' });
  check('parent access paused for both children', r.status === 200 && r.body.changed === 2, r.body);
  r = await post('/api/functions/parent-report', { student_code: 'C8-002' });
  check('paused parent access refused', r.body.success === false && /paused/.test(r.body.error), r.body);
  r = await hub('parents-list');
  check('parents list shows access', r.body.parents[0].children.every(c => c.access === false) && r.body.blocked.length === 2, r.body.error || r.body.parents);
  r = await hub('parent-access', { student_ids: [1, 2], enabled: true });
  r = await post('/api/functions/parent-report', { student_code: 'C8-002' });
  check('access allowed again', r.body.success === true, r.body);
  r = await post('/api/functions/parent-request', { student_code: 'C8-001', parent_name: 'Sunita Rao', subject: 'Leave on Friday', message: 'Asha has a medical appointment.' });
  check('parent sends a request', r.status === 200 && r.body.ok, r.body);
  r = await post('/api/functions/parent-request', { student_code: 'ZZ-9999', parent_name: 'X Y', subject: 'Hi', message: 'Hello there' });
  check('unknown code cannot send', r.status === 400, r.body);
  r = await hub('dashboard');
  check('dashboard counts the pending request', r.body.counts.pending_requests === 1, r.body.counts);
  r = await hub('parent-messages', { status: 'pending' });
  check('principal sees the request', r.body.messages.length === 1 && r.body.messages[0].student_name === 'Asha Rao', r.body);
  r = await hub('parent-message-update', { id: r.body.messages[0].id, status: 'resolved', response: 'Approved. Get well soon.' });
  check('principal replies', r.status === 200, r.body);
  r = await post('/api/functions/parent-report', { student_code: 'C8-001' });
  check('parent sees the reply', r.body.requests?.[0]?.response === 'Approved. Get well soon.' && r.body.requests[0].status === 'resolved', r.body.requests);

  console.log('attendance, RFID and corrections');
  const today = (await q('select nexora_admin.school_today()::text as d'))[0].d;
  const scan = (await q("select public.record_rfid_scan('AABBCCDD', 'main-gate', null) as r"))[0].r;
  check('RFID scan recorded', scan.result === 'present_marked', scan);
  await q("select public.record_rfid_scan('AABBCCDD', 'main-gate', null)");
  await q("select public.record_rfid_scan('DEADBEEF', 'main-gate', null)");
  r = await hub('attendance-live', { since_id: 0 });
  check('live view', r.status === 200 && r.body.today.present === 1 && r.body.taps.length === 3 && r.body.devices[0].online, r.body.error || r.body.today);
  r = await hub('rfid-overview');
  check('RFID overview: repeat taps, unknown cards, students without cards', r.body.repeats.length === 1 && r.body.unknown[0].card_uid === 'DEADBEEF'
    && r.body.without_card.length >= 2, r.body.error);
  r = await hub('attendance-records', { date: today, status: 'unmarked' });
  check('students without a record today', r.body.records.length === 3, r.body.error || r.body.records.length);
  r = await hub('attendance-correct', { date: today, student_code: 'C8-001', status: 'Leave' });
  check('correction needs a reason', r.status === 400 && /reason/i.test(r.body.error.message), r.body);
  r = await hub('attendance-correct', { date: today, student_code: 'C8-001', status: 'Leave', reason: 'Parent called: medical leave' });
  check('correction saved', r.status === 200, r.body);
  const rec = (await q("select status, source, scanned_at, device_id, corrected_by from public.attendance_records where student_code = 'C8-001' and attendance_date = $1", [today]))[0];
  check('original RFID tap kept on the record', rec.status === 'Leave' && rec.source === 'rfid' && rec.scanned_at && rec.device_id === 'main-gate' && rec.corrected_by === 'Mrs Rao', rec);
  check('scan history untouched', (await q("select count(*)::int as n from public.rfid_scan_events where card_uid = 'AABBCCDD'"))[0].n === 2);
  const corr = (await q('select * from nexora_admin.attendance_corrections'))[0];
  check('correction logged with who, when, why, before and after', corr.actor_name === 'Mrs Rao' && corr.before.status === 'Present' && corr.after.status === 'Leave' && corr.reason.startsWith('Parent'), corr);
  let blocked = null;
  try { await q('update nexora_admin.attendance_corrections set reason = $1', ['changed']); } catch (error) { blocked = error.message; }
  check('corrections log cannot be edited', /cannot be changed/.test(blocked || ''), blocked);
  blocked = null;
  try { await q('delete from nexora_admin.audit_log'); } catch (error) { blocked = error.message; }
  check('audit trail cannot be deleted', /cannot be deleted/.test(blocked || ''), blocked);
  r = await hub('attendance-correct', { date: '2099-01-01', student_code: 'C8-001', status: 'Present', reason: 'Future' });
  check('future date refused', r.status === 400, r.body);
  r = await hub('card-replace', { student_id: 1, card_uid: '55667788', reason: 'Card lost' });
  check('card replaced', r.status === 200 && (await q("select active from public.student_rfid_cards where card_uid = 'AABBCCDD'"))[0].active === false, r.body);
  r = await hub('card-assign', { student_id: 2, card_uid: '55667788' });
  check('a card in use cannot be given to another student', r.status === 409, r.body);
  r = await hub('attendance-student', { id: 1 });
  check('student attendance history', r.status === 200 && r.body.records.length === 1 && r.body.corrections.length === 1 && r.body.taps.length === 2, r.body.error);

  console.log('academics and examinations');
  r = await hub('mark-save', { student_id: 1, exam_name: 'Unit Test 1', subject: 'Maths', marks_obtained: 45, marks_total: 40 });
  check('mark above maximum refused', r.status === 400, r.body);
  r = await hub('mark-save', { student_id: 1, exam_name: 'Unit Test 1', subject: 'Maths', marks_obtained: 18, marks_total: 25 });
  check('mark saved', r.status === 200, r.body);
  const markId = r.body.id;
  await hub('mark-save', { student_id: 2, exam_name: 'Unit Test 1', subject: 'Maths', marks_obtained: 7, marks_total: 25 });
  r = await hub('mark-save', { id: markId, student_id: 1, exam_name: 'Unit Test 1', subject: 'Maths', marks_obtained: 20, marks_total: 25 });
  check('correcting a mark needs a reason', r.status === 400, r.body);
  r = await hub('mark-save', { id: markId, student_id: 1, exam_name: 'Unit Test 1', subject: 'Maths', marks_obtained: 20, marks_total: 25, reason: 'Re-totalled' });
  check('mark corrected and audited', r.status === 200 && (await q("select count(*)::int as n from nexora_admin.audit_log where action = 'marks.update'"))[0].n === 1, r.body);
  r = await hub('academics', {});
  check('academic overview', r.status === 200 && r.body.summary.marks === 2 && r.body.by_subject[0].subject === 'Maths' && r.body.support.length === 1
    && r.body.support[0].student_name === 'Vikram Shah', r.body.error || r.body);
  r = await hub('marks-list', { class_name: 'Class 8' });
  check('marks list', r.body.total === 2, r.body);

  const examAt = new Date(Date.now() + 3 * 86400000).toISOString();
  r = await hub('exam-save', { title: 'Term 1', subject: 'Science', class_names: ['Class 8'], starts_at: examAt, duration_minutes: 90, max_marks: 50, status: 'published', announce: true });
  check('exam created and published', r.status === 200 && r.body.students === 3, r.body);
  const examId = r.body.id;
  r = await hub('exam-save', { title: 'term 1', subject: 'Science', class_names: ['Class 8', 'Class 9'], starts_at: examAt, duration_minutes: 60, max_marks: 50 });
  check('duplicate exam refused', r.status === 409 && r.body.error.code === 'duplicate_exam', r.body);
  r = await hub('exam-save', { title: 'Term 1', subject: 'English', class_names: ['Class 8'], starts_at: examAt, duration_minutes: 30, max_marks: 50 });
  check('class time clash refused', r.status === 409, r.body);
  r = await hub('exam-marks-save', { id: examId, marks: [{ student_id: 1, marks_obtained: 51 }] });
  check('marks above the exam maximum refused', r.status === 400, r.body);
  r = await hub('exam-marks-save', { id: examId, marks: [{ student_id: 3, marks_obtained: 10 }] });
  check('marks for a student outside the exam refused', r.status === 400, r.body);
  r = await hub('exam-marks-save', { id: examId, marks: [{ student_id: 1, marks_obtained: 44 }, { student_id: 2, marks_obtained: 31.5 }] });
  check('exam marks saved', r.status === 200 && r.body.saved === 2, r.body);
  r = await hub('exam-results', { id: examId });
  check('exam results', r.body.stats.entered === 2 && Number(r.body.stats.highest) === 88, r.body.error || r.body.stats);
  r = await post('/api/auth/login', { email: 'c8-001@students.pulse.app', password: 'x' });
  await hub('student-password', { id: 1, password: 'asha-password-1' });
  r = await post('/api/auth/login', { email: 'c8-001@students.pulse.app', password: 'asha-password-1' });
  const asha = r.body;
  const studentMarks = async () => (await (await fetch(server.url + '/api/db/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + asha.access_token },
    body: JSON.stringify({ table: 'student_marks', action: 'select', columns: 'exam_name,subject' }) })).json()).data;
  let mine = await studentMarks();
  check('held results hidden from the student; other marks visible', mine.length === 1 && mine[0].exam_name === 'Unit Test 1', mine);
  const exams = await (await fetch(server.url + '/api/db/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + asha.access_token },
    body: JSON.stringify({ table: 'nexora_exams', action: 'select', columns: 'title,subject' }) })).json();
  check('student sees the published exam', exams.data?.length === 1 && exams.data[0].title === 'Term 1', exams);
  r = await hub('exam-results-publish', { id: examId, publish: true });
  check('results published', r.status === 200, r.body);
  mine = await studentMarks();
  check('published results visible to the student', mine.length === 2, mine);

  console.log('timetable');
  r = await hub('timetable-save', { day_of_week: 'Monday', start_time: '09:00', end_time: '09:45', title: 'Maths', subject: 'Maths', class_name: 'Class 8', teacher_id: anita.id });
  check('period saved', r.status === 200, r.body);
  r = await hub('timetable-save', { day_of_week: 'Monday', start_time: '09:30', end_time: '10:15', title: 'Maths', subject: 'Maths', class_name: 'Class 9', teacher_id: anita.id });
  check('teacher conflict refused', r.status === 409 && /Teacher conflict/.test(r.body.error.message), r.body);
  r = await hub('timetable-save', { day_of_week: 'Monday', start_time: '09:15', end_time: '10:00', title: 'English', class_name: 'Class 8', teacher_id: ravi.id });
  check('class conflict refused', r.status === 409 && /Class conflict/.test(r.body.error.message), r.body);
  r = await hub('timetable-save', { day_of_week: 'Monday', start_time: '09:00', end_time: '09:45', title: 'English', class_name: 'Class 9', teacher_id: ravi.id, published: false });
  check('draft period saved', r.status === 200, r.body);
  r = await hub('timetable-list', { class_name: 'Class 8' });
  check('class timetable', r.body.periods.length === 1 && r.body.periods[0].teacher_name === 'Anita Desai' && r.body.drafts === 1 && r.body.conflicts.length === 0, r.body.error || r.body);
  r = await hub('timetable-list', { teacher_id: ravi.id });
  check('teacher timetable', r.body.periods.length === 1, r.body);
  const tt = await (await fetch(server.url + '/api/db/query', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + asha.access_token },
    body: JSON.stringify({ table: 'pulse_timetable', action: 'select', columns: 'title,class_name' }) })).json();
  check('student sees only their class\'s published periods', tt.data.length === 1 && tt.data[0].class_name === 'Class 8', tt);
  r = await hub('timetable-publish', { announce: true });
  check('drafts published', r.status === 200 && r.body.published === 1, r.body);
  r = await post('/api/functions/parent-report', { student_code: 'C9-001' });
  check('parent sees the class timetable', r.body.timetable?.length === 1 && r.body.timetable[0].title === 'English', r.body.timetable);

  console.log('announcements');
  await db.query(`insert into public.push_subscriptions (endpoint, p256dh, auth, role, student_code) values
    ('https://push.example/c9', 'p256dh-key-0123456789', 'auth-key-0123', 'parent', 'C9-001'),
    ('https://push.example/c8', 'p256dh-key-0123456789', 'auth-key-0123', 'parent', 'C8-001')`);
  server.pushed.length = 0;
  r = await hub('announcement-save', { title: 'Sports day', body: 'Sports day is on Friday.', audience: ['students', 'parents'], target: 'classes', class_names: ['Class 9'],
    published: true, pinned: true, push: true });
  check('announcement published to one class with a phone notification', r.status === 200 && r.body.push_result?.sent === 1 && server.pushed.length === 1
    && server.pushed[0].endpoint.endsWith('/c9'), { body: r.body, pushed: server.pushed });
  r = await post('/api/functions/parent-report', { student_code: 'C9-001' });
  check('class 9 parent sees it', r.body.announcements.some(a => a.title === 'Sports day'), r.body.announcements);
  r = await post('/api/functions/parent-report', { student_code: 'C8-001' });
  check('class 8 parent does not', !r.body.announcements.some(a => a.title === 'Sports day'), r.body.announcements);
  r = await hub('announcement-save', { title: 'Later', body: 'Scheduled news', audience: ['teachers'], published: true, publish_at: new Date(Date.now() + 86400000).toISOString() });
  check('scheduled announcement', r.status === 200 && !r.body.push_result, r.body);
  r = await hub('announcements-list');
  const states = Object.fromEntries(r.body.announcements.map(a => [a.title, a.state]));
  check('announcement states', states['Sports day'] === 'live' && states.Later === 'scheduled', states);
  const sportsId = r.body.announcements.find(a => a.title === 'Sports day').id;
  r = await hub('announcement-withdraw', { id: sportsId });
  r = await post('/api/functions/parent-report', { student_code: 'C9-001' });
  check('withdrawn announcement disappears', !r.body.announcements.some(a => a.title === 'Sports day'));

  console.log('notifications');
  server.pushed.length = 0;
  r = await hub('notify-send', { title: 'Early closing', message: 'School closes at 12:00 today.', audience: ['parents'], target: 'classes', class_names: ['Class 8'], priority: 'urgent', keep_days: 1 });
  check('urgent notice to one class', r.status === 200 && r.body.push_result?.sent === 1 && server.pushed[0]?.endpoint.endsWith('/c8') && server.pushed[0].urgent === true
    && server.pushed[0].title.startsWith('⚠️'), { body: r.body, pushed: server.pushed });
  const notices = (await q("select nexora_admin.parent_announcements('C8-001', 'Class 8') as a"))[0].a;
  check('the notice also shows in the parent portal', notices.some(a => a.title === '⚠️ Early closing'), notices);
  r = await hub('notify-send', { title: 'X', message: 'Y', audience: ['teachers'], target: 'students', student_ids: [1] });
  check('teachers-only message to chosen students refused', r.status === 400, r.body);
  r = await hub('notifications-overview');
  const delivered = r.body.history?.find(n => n.title === 'Early closing');
  check('delivery recorded', r.status === 200 && delivered?.status === 'sent' && delivered.devices === 1 && delivered.sent === 1 && r.body.configured === true
    && r.body.devices.some(d => d.role === 'parent'), r.body);
  server.pushed.length = 0;
  r = await hub('announcement-save', { title: 'Fee reminder', body: 'Fees are due.', audience: ['parents'], published: true, push: true,
    publish_at: new Date(Date.now() + 60 * 60000).toISOString() });
  check('scheduled announcement waits for its time', r.status === 200 && r.body.push_result?.scheduled === true && server.pushed.length === 0, r.body);
  await server.push.processScheduled();
  check('nothing sent before the publish time', server.pushed.length === 0, server.pushed);
  await db.query("update public.announcements set publish_at = now() - interval '1 minute' where title = 'Fee reminder'");
  await server.push.processScheduled();
  check('sent once it is due', server.pushed.length === 2 && server.pushed.every(p => p.title === '📣 Fee reminder'), server.pushed);
  await server.push.processScheduled();
  check('and only once', server.pushed.length === 2);
  r = await hub('settings-save', { key: 'notifications', value: { homework: true, attendance: true, marks: true, announcements: false } });
  server.pushed.length = 0;
  r = await hub('announcement-save', { title: 'Quiet news', body: 'No push please.', audience: ['parents'], published: true, push: true });
  check('announcement switch off: no phone notification', server.pushed.length === 0 && /switched off/.test(r.body.push_result?.skipped || ''), r.body);
  await hub('settings-save', { key: 'notifications', value: { homework: true, attendance: true, marks: true, announcements: true } });

  console.log('reports');
  const kinds = ['attendance_register', 'attendance_daily', 'attendance_students', 'attendance_classes', 'attendance_days', 'attendance_months', 'class_performance',
    'student_performance', 'exam_results', 'teacher_activity', 'rfid_activity', 'parent_activity', 'school_activity', 'corrections', 'students', 'teachers', 'parents'];
  for (const kind of kinds) {
    r = await hub('report', { kind, from: '2026-01-01', to: today });
    check(`report ${kind}`, r.status === 200 && Array.isArray(r.body.rows) && Array.isArray(r.body.columns), r.body?.error);
  }
  r = await hub('report', { kind: 'exam_results', exam_id: examId });
  check('exam results report', r.body.rows.length === 3, r.body);
  r = await hub('report', { kind: 'nope' });
  check('unknown report refused', r.status === 400);

  console.log('academic structure and settings');
  r = await hub('subject-save', { name: 'Computer Science', code: 'CS' });
  check('subject saved', r.status === 200, r.body);
  r = await hub('subjects-list');
  check('subjects list', r.body.subjects.some(s => s.name === 'Computer Science' && s.code === 'CS'), r.body);
  r = await hub('year-save', { name: '2026-27', starts_on: '2026-06-01', ends_on: '2027-03-31', is_current: true });
  check('academic year saved', r.status === 200, r.body);
  r = await hub('year-save', { name: '2026-27b', starts_on: '2026-09-01', ends_on: '2027-05-31' });
  check('overlapping year refused', r.status === 409, r.body);
  r = await hub('class-save', { name: 'Class 10', grade: '10', division: 'B', class_teacher_id: ravi.id });
  check('class saved', r.status === 200, r.body);
  r = await hub('settings-save', { key: 'school', value: { name: 'Green Valley School', email: 'office@school.example' } });
  check('school settings', r.status === 200, r.body);
  r = await hub('settings-save', { key: 'portal', value: { student_portal: false, teacher_portal: true, parent_code_access: true, parent_show_attendance: true,
    parent_show_homework: true, parent_show_timetable: true, parent_show_teacher_notes: true } });
  check('student portal switched off', r.status === 200, r.body);
  r = await post('/api/auth/login', { email: 'c8-001@students.pulse.app', password: 'asha-password-1' });
  check('students cannot sign in while it is off', r.status === 403 && r.body.error.code === 'portal_closed', r.body);
  r = await post('/api/auth/teacher-login', { login_code: 'LOGIN-CODE', access_code: 'ACCESS-CODE' });
  check('teachers still can', r.status === 200);
  await hub('settings-save', { key: 'portal', value: { student_portal: true, teacher_portal: true, parent_code_access: true, parent_show_attendance: true,
    parent_show_homework: true, parent_show_timetable: true, parent_show_teacher_notes: true } });
  r = await post('/api/auth/login', { email: 'c8-001@students.pulse.app', password: 'asha-password-1' });
  check('back on', r.status === 200);
  r = await hub('settings-save', { key: 'notifications', value: { homework: false, attendance: true, marks: true, announcements: true } });
  check('notification preferences', r.status === 200, r.body);
  r = await hub('settings-save', { key: 'attendance', value: { late_after: '08:45', leaderboard_for_students: true } });
  check('attendance settings', r.status === 200, r.body);
  r = await hub('settings-get');
  check('settings read back', r.body.school.name === 'Green Valley School' && r.body.notifications.homework === false && r.body.attendance.late_after === '08:45', r.body);

  console.log('audit trail');
  r = await hub('audit-log', {});
  const actions = new Set(r.body.entries.map(e => e.action));
  r = await hub('audit-log', { limit: 500 });
  r.body.entries.forEach(e => actions.add(e.action));
  for (const action of ['teacher.create', 'teacher.update', 'teacher.suspend', 'teacher.credentials_reset', 'student.create', 'student.archive', 'card.replace',
    'attendance.correct', 'exam.create', 'marks.update', 'announcement.publish', 'settings.portal', 'parent.access_off']) {
    check(`audited: ${action}`, actions.has(action));
  }
  const entry = r.body.entries.find(e => e.action === 'attendance.correct');
  check('entries name who, when and what', entry.actor_name === 'Mrs Rao' && entry.created_at && entry.target_id.startsWith('C8-001') && entry.details.reason, entry);
  r = await hub('audit-log', { area: 'teacher' });
  check('audit filter by area', r.body.entries.every(e => e.action.startsWith('teacher.')) && r.body.total >= 4, r.body.total);

  console.log('step-up, limits and sign-out');
  await db.query("update nexora_admin.sessions set step_up_at = now() - interval '1 hour'");
  r = await hub('teacher-credentials', { id: ravi.id, generate_access_code: true });
  check('sensitive action asks for the secret code again', r.status === 403 && r.body.error.code === 'step_up_required', r.body);
  r = await hub('step-up', { secret_code: 'WRONG' });
  check('wrong confirmation refused', r.status === 401, r.body);
  r = await hub('step-up', { secret_code: SECRET });
  check('confirmation accepted', r.status === 200, r.body);
  r = await hub('teacher-credentials', { id: ravi.id, generate_access_code: true });
  check('then allowed', r.status === 200, r.body);
  await db.query("update nexora_admin.sessions set last_seen_at = now() - interval '2 hours'");
  r = await hub('dashboard');
  check('idle session expires', r.status === 401 && r.body.error.code === 'admin_session_expired', r.body);
  r = await post('/api/principal/login', { school_code: SCHOOL, login_code: LOGIN, secret_code: SECRET });
  TOKEN = r.body.token;
  r = await hub('logout');
  check('sign out', r.status === 200);
  r = await hub('dashboard');
  check('token dead after sign-out', r.status === 401, r.body);
  for (let i = 0; i < 6; i++) r = await post('/api/principal/login', { school_code: SCHOOL, login_code: LOGIN, secret_code: 'nope' + i });
  check('too many attempts from one address', r.status === 429 || r.status === 423, r.body);
  check('account locked after repeated failures', (await q('select locked_until > now() as locked from nexora_admin.accounts where is_primary'))[0].locked);
  check('no server errors logged', server.errors.length === 0, server.errors);
} catch (error) {
  check('unexpected error: ' + (error?.stack || error), false);
} finally {
  await server.close();
}
finish('PRINCIPAL HUB');

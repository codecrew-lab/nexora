// Principal Hub in code sign-in mode: the real principal.html in jsdom against the
// server version deployed before the Principal Hub, signing in with the login code and access code.
//   cd tests && npm install && node principal-staff.test.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { createChecker, createDatabase, repo } from './support.mjs';
import { createPgliteDatabase } from '../server/src/db.js';

const { check, finish } = createChecker();
const db = await createDatabase({ until: '20261206' });
const q = async (sql, params) => (await db.query(sql, params)).rows;

// Admin Hub codes, made the way the old `npm run admin:setup` made them.
const SCHOOL = 'SCH-TEST-CODE-0001', LOGIN = 'ADM-TEST-0001', SECRET = 'SECR-ETCO-DE00-0001';
await db.query(`insert into nexora_admin.settings (key, value) values ('school_code', jsonb_build_object('hash', nexora_admin.hash_code($1)))
  on conflict (key) do update set value = excluded.value`, [SCHOOL]);
await db.query(`insert into nexora_admin.accounts (display_name, login_code_hash, login_lookup, secret_code_hash, is_primary)
  values ('Mrs Rao', nexora_admin.hash_code($1), nexora_admin.lookup_hash($1), nexora_admin.hash_code($2), true)`, [LOGIN, SECRET]);
await db.exec(`
  insert into nexora_admin.classes (name) values ('Class 8'), ('Class 9');
  insert into public.students (student_code, student_name, class_name) values ('C8-001', 'Asha Rao', 'Class 8'), ('C9-001', 'Meera Iyer', 'Class 9');
  insert into public.attendance_records (student_code, attendance_date, status) values ('C8-001', nexora_admin.school_today(), 'Present');
`);

// The pre-Principal-Hub server, with its imports pointed at this checkout.
const source = fs.readFileSync(`${repo}/tests/fixtures/server-before-principal-hub.js`, 'utf8')
  .replace("from 'bcryptjs'", `from '${pathToFileURL(`${repo}/server/node_modules/bcryptjs/index.js`).href}'`)
  .replace(/from '\.\/(errors|auth|query)\.js'/g, (_, name) => `from '${pathToFileURL(`${repo}/server/src/${name}.js`).href}'`);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-legacy-')), 'app.mjs');
fs.writeFileSync(file, source);
const { createApp } = await import(pathToFileURL(file).href);
const errors = [];
const app = createApp({ db: createPgliteDatabase(db), config: { jwtSecret: 'test-jwt-secret-0123456789abcdef0123456789abcdef', teacherLoginCode: 'LOGIN-CODE',
  teacherAccessCode: 'ACCESS-CODE', rfidDeviceSecret: '', allowedOrigins: ['https://codecrew-lab.github.io'], trustProxy: false },
  log: { error: (...a) => errors.push(a.join(' ')), warn() {}, log() {} }, push: null });
const server = http.createServer(app);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;

const read = name => fs.readFileSync(`${repo}/${name}`, 'utf8');
const origin = 'https://codecrew-lab.github.io';
const dom = new JSDOM(read('principal.html').replace(/<script[\s\S]*?<\/script>/g, ''), { url: `${origin}/nexora/principal.html`, runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
const pageErrors = [];
window.console.error = (...a) => pageErrors.push(a.join(' '));
window.addEventListener('error', e => pageErrors.push(e.message));
window.addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.stack || e.reason)));
window.NEXORA_API_URL = url;
window.NEXORA_PRINCIPAL_SIGNIN = 'staff'; // the older two-code sign-in, kept for tests only
window.fetch = (u, o = {}) => fetch(u, { ...o, headers: { ...o.headers, Origin: origin } });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.eval([read('vendor/bcrypt.js'), read('nexora-api.js'), read('principal-legacy.js'), read('principal-staff.js'), read('principal-hub.js'), read('principal-hub-views.js')].join('\n;\n'));
window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

const $ = sel => window.document.querySelector(sel);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (cond, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(25); } return false; };
const type = (sel, value) => { const el = $(sel); el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
const click = el => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const modalButton = text => [...window.document.querySelectorAll('.modal-foot .btn')].reverse().find(b => b.textContent.trim() === text);
const signIn = secret => { type('#schoolCode', SCHOOL); type('#loginCode', LOGIN); type('#secretCode', secret); $('#signinForm').dispatchEvent(new window.Event('submit', { cancelable: true })); };

try {
  console.log('code sign-in');
  check('login and access codes are the sign-in', await until(() => !$('#signin').hidden) && $('#schoolField').hidden && /^Login code$/.test($('#loginLabel').textContent));
  type('#loginCode', 'LOGIN-CODE'); type('#secretCode', 'wrong');
  $('#signinForm').dispatchEvent(new window.Event('submit', { cancelable: true }));
  check('wrong code refused', await until(() => /not correct/.test($('#signinError').textContent)) && $('#app').hidden, $('#signinError').textContent);
  type('#loginCode', 'LOGIN-CODE'); type('#secretCode', 'ACCESS-CODE');
  $('#signinForm').dispatchEvent(new window.Event('submit', { cancelable: true }));
  check('signed in with the login and access codes', await until(() => !$('#app').hidden), $('#signinError').textContent);
  check('code sign-in mode', window.PH.staff === true && window.sessionStorage.getItem('nexora-principal-token') === 'staff');
  check('sections this account cannot use are hidden', !$('#nav a[data-view="teachers"]') && !$('#nav a[data-view="audit"]') && $('#nav a[data-view="exams"]') && $('#nav a[data-view="timetable"]'));

  console.log('every section loads');
  for (const key of ['dashboard', 'students', 'attendance', 'rfid', 'academics', 'exams', 'timetable', 'notifications', 'reports', 'settings']) {
    await window.PH.go(key);
    await sleep(50); await until(() => !$('#view .loading'), 15000); // slow machines (CI): wait until the section has loaded
    const text = $('#view').textContent;
    check(`${key} renders`, !/could not be loaded|Could not load/.test(text) && !$('#view .loading'), text.slice(0, 240));
  }
  await window.PH.go('dashboard');
  // The dashboard numbers count up to their value.
  const studentsMetric = () => $('#view .metric[data-go="students"] .metric-value');
  check('dashboard numbers are live', await until(() => studentsMetric()?.textContent.trim() === '2', 15000) && /Current-server mode/.test($('#view').textContent), studentsMetric()?.textContent);

  console.log('students');
  await window.PH.go('students');
  click($('#sAdd'));
  await until(() => $('#sf'));
  type('#sf [name=student_name]', 'Kiran Patel');
  $('#sf [name=class_name]').value = 'Class 9';
  type('#sf [name=guardian_name]', 'Mr Patel');
  type('#sf [name=card_uid]', 'A1B2C3D4');
  click(modalButton('Add student'));
  check('student created with login and card', await until(() => window.document.querySelectorAll('.credential strong').length === 2), [...window.document.querySelectorAll('.modal-error')].map(e => e.textContent));
  const creds = [...window.document.querySelectorAll('.credential strong')].map(x => x.textContent);
  click(modalButton('Done'));
  let r = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: creds[0].toLowerCase() + '@students.pulse.app', password: creds[1] }) });
  check('the new student signs in', r.status === 200);
  const kiran = (await q("select id, guardian_name from public.students where student_name = 'Kiran Patel'"))[0];
  check('guardian saved and card active', kiran.guardian_name === 'Mr Patel' && (await q("select active from public.student_rfid_cards where card_uid = 'A1B2C3D4'"))[0]?.active);
  const call = (a, b) => window.PHStaff.call(a, b);
  let refused = null;
  try { await call('card-replace', { student_id: 1, card_uid: 'A1B2C3D4' }); } catch (e) { refused = e; }
  check('a card in use is refused', refused?.code === 'card_in_use', refused?.message);
  await call('card-replace', { student_id: 1, card_uid: '0A0B0C0D' });
  check('card replaced', (await q("select active from public.student_rfid_cards where card_uid = '0A0B0C0D'"))[0]?.active);

  console.log('attendance, exams, timetable, settings');
  const today = (await q('select nexora_admin.school_today()::text as d'))[0].d;
  await call('attendance-correct', { date: today, student_code: 'C9-001', status: 'Absent' });
  check('attendance corrected', (await q("select status from public.attendance_records where student_code = 'C9-001'"))[0]?.status === 'Absent');
  const at = new Date(Date.now() + 2 * 86400000).toISOString();
  const ex = await call('exam-save', { title: 'Term 1', subject: 'Maths', class_names: ['Class 8'], starts_at: at, duration_minutes: 60, max_marks: 50, status: 'published' });
  check('exam created for the class', ex.ok && ex.students === 1, ex);
  refused = null;
  try { await call('exam-save', { title: 'term 1', subject: 'Maths', class_names: ['Class 8'], starts_at: at, duration_minutes: 60, max_marks: 50 }); } catch (e) { refused = e; }
  check('duplicate exam refused', refused?.code === 'duplicate_exam');
  refused = null;
  try { await call('exam-marks-save', { id: ex.id, marks: [{ student_id: 1, marks_obtained: 60 }] }); } catch (e) { refused = e; }
  check('marks above the maximum refused', /more than the maximum/.test(refused?.message || ''));
  await call('exam-marks-save', { id: ex.id, marks: [{ student_id: 1, marks_obtained: 42 }] });
  const res = await call('exam-results', { id: ex.id });
  check('exam results', res.stats.entered === 1 && res.stats.average === 84, res.stats);
  const marks = await (await fetch(`${url}/api/db/query`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + JSON.parse(window.sessionStorage.getItem('nexora-principal-staff')).access_token },
    body: JSON.stringify({ table: 'student_marks', action: 'select', columns: 'marks_obtained,marks_total' }) })).json();
  check('mark stored with the exam maximum', Number(marks.data[0].marks_total) === 50, marks);
  await call('timetable-save', { day_of_week: 'Monday', start_time: '09:00', end_time: '09:45', title: 'Maths' });
  refused = null;
  try { await call('timetable-save', { day_of_week: 'Monday', start_time: '09:30', end_time: '10:00', title: 'Science' }); } catch (e) { refused = e; }
  check('timetable clash refused', refused?.code === 'conflict');
  await call('settings-save', { key: 'attendance', value: { late_after: '08:40', leaderboard_for_students: true } });
  check('attendance settings saved', (await q("select to_char(late_after, 'HH24:MI') as t from public.attendance_settings"))[0].t === '08:40');
  const perf = await call('academics', {});
  check('performance analytics', perf.summary.marks === 1 && perf.by_subject[0].subject === 'Maths', perf.summary);
  for (const kind of ['attendance_daily', 'attendance_days', 'attendance_students', 'attendance_classes', 'attendance_months', 'attendance_register', 'class_performance', 'student_performance', 'exam_results', 'rfid_activity', 'students']) {
    const rep = await call('report', { kind, from: today, to: today });
    check(`report ${kind}`, Array.isArray(rep.rows) && rep.columns.length > 0);
  }
  refused = null;
  try { await call('teachers-list', {}); } catch (e) { refused = e; }
  check('teacher management answers clearly', refused?.code === 'needs_update');

  console.log('announcements');
  check('announcements stay hidden until the database allows them', !$('#nav a[data-view="announcements"]') && await window.PHStaff.canAnnounce() === false);
  await db.exec(fs.readFileSync(`${repo}/db/migrations/20261209120000_hub_code_announcements.sql`, 'utf8'));
  check('the database now allows them', await window.PHStaff.canAnnounce() === true);
  await call('announcement-save', { title: 'Sports day', body: 'Friday on the main ground.', audience: ['students', 'parents'], target: 'all', published: true, push: false });
  await call('announcement-save', { title: 'Class 8 trip', body: 'Bring a packed lunch.', audience: ['students'], target: 'classes', class_names: ['Class 8'], published: false });
  let an = (await call('announcements-list')).announcements;
  const live = an.find(a => a.title === 'Sports day'), draft = an.find(a => a.title === 'Class 8 trip');
  check('announcement published and listed', live?.state === 'live' && draft?.state === 'draft' && draft.class_name === 'Class 8', an);
  const [{ n: visible }] = (await db.query("select count(*)::int as n from public.announcements where published and title = 'Sports day'")).rows;
  check('stored in the school database', visible === 1);
  await call('announcement-save', { id: draft.id, title: 'Class 8 trip', body: 'Bring a packed lunch and water.', audience: ['students', 'parents'], target: 'classes', class_names: ['Class 8'], published: true });
  await call('announcement-withdraw', { id: live.id });
  an = (await call('announcements-list')).announcements;
  check('edited and withdrawn', an.find(a => a.id === draft.id)?.state === 'live' && an.find(a => a.id === live.id)?.state === 'draft');
  await call('announcement-delete', { id: live.id });
  check('deleted', !(await call('announcements-list')).announcements.some(a => a.id === live.id));
  refused = null;
  try { await call('announcement-save', { title: 'x', body: 'y', audience: ['students'], target: 'students', published: true }); } catch (e) { refused = e; }
  check('chosen-student announcements point to notifications', /notification/.test(refused?.message || ''));

  console.log('sign-out');
  click($('#signOut'));
  await until(() => modalButton('Sign out'));
  click(modalButton('Sign out'));
  check('signed out', await until(() => !$('#signin').hidden) && !window.sessionStorage.getItem('nexora-principal-staff'));
  check('no page errors', pageErrors.length === 0, pageErrors);
  check('no server errors', errors.length === 0, errors);
} catch (error) {
  check('unexpected error: ' + (error?.stack || error), false);
} finally {
  server.close();
  window.close();
}
finish('PRINCIPAL CODE SIGN-IN MODE');

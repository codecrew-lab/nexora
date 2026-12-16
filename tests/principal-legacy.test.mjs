// Principal Hub in current-server mode: the real principal.html in jsdom
// against the server version deployed before the Principal Hub
// (fixtures/server-before-principal-hub.js) and a database without the
// Principal Hub migrations, signing in with Admin Hub codes. This is what runs
// until the NEXORA server is updated.
//   cd tests && npm install && node principal-legacy.test.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { createChecker, createDatabase, repo } from './support.mjs';
import { createPgliteDatabase } from '../server/src/db.js';
import { setupPrincipal } from '../server/scripts/principal.js';

const { check, finish } = createChecker();
const db = await createDatabase({ until: '20261206' });
const q = async (sql, params) => (await db.query(sql, params)).rows;

// Codes made long ago and since lost, the way the old `npm run admin:setup` made them...
await db.query(`insert into nexora_admin.settings (key, value) values ('school_code', jsonb_build_object('hash', nexora_admin.hash_code('SCH-LOST-CODE-0000')))
  on conflict (key) do update set value = excluded.value`);
await db.query(`insert into nexora_admin.accounts (display_name, login_code_hash, login_lookup, secret_code_hash, is_primary, failed_attempts, locked_until)
  values ('Mrs Rao', nexora_admin.hash_code('ADM-LOST-0000'), nexora_admin.lookup_hash('ADM-LOST-0000'), nexora_admin.hash_code('LOST-LOST-LOST-0000'), true, 3, now() + interval '20 minutes')`);
// ...and replaced on this pre-update database by `npm run principal:setup -- --reset-principal --reset-school-code`
// with the principal's three codes from .env.
const SCHOOL = 'SCH-TEST-CODE-0001', LOGIN = 'PRN-TEST-0001', SECRET = 'SECR-ETCO-DE00-0001';
const printed = await setupPrincipal((sql, params) => db.query(sql, params),
  { 'school-code': SCHOOL, 'login-code': LOGIN, 'secret-code': SECRET, fromEnv: true, 'reset-principal': true, 'reset-school-code': true });
check('principal:setup resets the three codes on the current database', printed.length === 4 && printed[0][1] === SCHOOL && printed[2][1] === LOGIN && printed[3][1] === SECRET, JSON.stringify(printed.map(p => p[0])));
const [acct] = await q('select count(*)::int n, bool_and(locked_until is null and failed_attempts = 0) ok from nexora_admin.accounts');
check('one principal account, unlocked', acct.n === 1 && acct.ok, JSON.stringify(acct));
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
  console.log('sign-in with the Admin Hub codes');
  check('sign-in screen', await until(() => !$('#signin').hidden));
  check('the principal\'s three codes asked for, one per step', !$('#schoolField').hidden && $('#loginField').hidden && $('#secretField').hidden && !$('#kindSwitch')
    && /Step 1 of 3/.test($('#stepText').textContent) && /^Principal login code$/.test($('#loginLabel').textContent) && /^Principal secret code$/.test($('#secretLabel').textContent), $('#stepText').textContent);
  signIn('WRONG-CODE');
  check('wrong code: one generic message', await until(() => /not correct/.test($('#signinError').textContent)) && $('#app').hidden, $('#signinError').textContent);
  signIn(SECRET);
  check('signed in on the current server', await until(() => !$('#app').hidden), $('#signinError').textContent);
  check('current-server mode is on', window.PH.legacy === true);
  check('sections the current server lacks are hidden', !$('#nav a[data-view="exams"]') && !$('#nav a[data-view="timetable"]') && $('#nav a[data-view="teachers"]'));

  console.log('every section loads');
  for (const key of ['dashboard', 'teachers', 'students', 'parents', 'attendance', 'rfid', 'academics', 'announcements', 'notifications', 'reports', 'settings', 'audit']) {
    await window.PH.go(key);
    await sleep(50); await until(() => !$('#view .loading'), 15000); // slow machines (CI): wait until the section has loaded
    const text = $('#view').textContent;
    check(`${key} renders`, !/could not be loaded|Could not load|arrives with the NEXORA server update\. Everything/.test(text) && !$('#view .loading'), text.slice(0, 240));
  }

  console.log('teachers');
  await window.PH.go('teachers');
  click($('#tAdd'));
  await until(() => $('#tf'));
  type('#tf [name=full_name]', 'Anita Desai');
  [...window.document.querySelectorAll('#tf input[name=classes]')].find(i => i.value === 'Class 8').checked = true;
  type('#tf [name=new_subjects]', 'Maths');
  click(modalButton('Create teacher'));
  check('login and access codes shown', await until(() => window.document.querySelectorAll('.credential strong').length === 2), [...window.document.querySelectorAll('.modal-error')].map(e => e.textContent));
  const shown = [...window.document.querySelectorAll('.credential strong')].map(s => s.textContent);
  click(modalButton('Done'));
  const t = (await q("select id, login_code, access_hash from (select id, login_code, access_code_hash as access_hash from nexora_admin.teachers where full_name = 'Anita Desai') x"))[0];
  check('teacher saved', t && shown[0] === t.login_code, { shown, t });
  let r = await fetch(`${url}/api/auth/teacher-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login_code: shown[0], access_code: shown[1] }) });
  check('the teacher signs in to the Teacher portal with those codes', r.status === 200, await r.text());
  await window.PH.go('teachers');
  await until(() => $('#tShowCodes'), 15000);
  $('#tShowCodes').checked = true;
  $('#tShowCodes').dispatchEvent(new window.Event('change'));
  check('principal can see the access code', $('#tTable').textContent.includes(shown[1]));

  console.log('students, attendance, notices');
  await window.PH.go('students');
  click($('#sAdd'));
  await until(() => $('#sf'));
  type('#sf [name=student_name]', 'Kiran Patel');
  $('#sf [name=class_name]').value = 'Class 9';
  click(modalButton('Add student'));
  check('student login shown', await until(() => window.document.querySelectorAll('.credential strong').length === 2), [...window.document.querySelectorAll('.modal-error')].map(e => e.textContent));
  const creds = [...window.document.querySelectorAll('.credential strong')].map(s => s.textContent);
  click(modalButton('Done'));
  r = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: creds[0].toLowerCase() + '@students.pulse.app', password: creds[1] }) });
  check('the new student signs in', r.status === 200, { status: r.status, body: r.status === 200 ? '' : await r.text(), code: creds[0], passwordLength: (creds[1] || '').length });
  const today = (await q('select nexora_admin.school_today()::text as d'))[0].d;
  const out = await window.PHLegacy.call('attendance-correct', { date: today, student_code: 'C9-001', status: 'Leave', reason: 'Parent called' }, window.sessionStorage.getItem('nexora-principal-token'));
  check('attendance correction saved', out.ok === true && (await q("select status from public.attendance_records where student_code = 'C9-001'"))[0]?.status === 'Leave');
  const corr = await window.PHLegacy.call('attendance-corrections', {}, window.sessionStorage.getItem('nexora-principal-token'));
  check('correction listed with its reason', corr.corrections[0]?.reason === 'Parent called' && corr.corrections[0].student_code === 'C9-001', corr);
  const notice = await window.PHLegacy.call('notify-send', { title: 'Sports day', message: 'Friday', audience: ['students', 'parents'], target: 'classes', class_names: ['Class 8'] }, window.sessionStorage.getItem('nexora-principal-token'));
  check('notice posted to a class', notice.ok === true && (await q("select count(*)::int as n from public.announcements where class_name = 'Class 8'"))[0].n === 1, notice);
  let refused = null;
  try { await window.PHLegacy.call('exams-list', {}, 'x'); } catch (error) { refused = error; }
  check('missing parts answer clearly', refused?.code === 'needs_update' && /server update/.test(refused.message));
  const rep = await window.PHLegacy.call('report', { kind: 'attendance_classes', from: today, to: today }, window.sessionStorage.getItem('nexora-principal-token'));
  check('reports run', Array.isArray(rep.rows) && rep.columns.includes('class_name'), rep);

  console.log('sign-out');
  click($('#signOut'));
  await until(() => modalButton('Sign out'));
  click(modalButton('Sign out'));
  check('signed out', await until(() => !$('#signin').hidden));
  let sessionsLeft = 1; for (let i = 0; i < 100 && sessionsLeft; i++) { sessionsLeft = (await q('select count(*)::int as n from nexora_admin.sessions'))[0].n; if (sessionsLeft) await sleep(100); } // sign-out may still be on its way
  check('server session ended', (await q('select count(*)::int as n from nexora_admin.sessions'))[0].n === 0);
  check('no page errors', pageErrors.length === 0, pageErrors);
  check('no server errors', errors.length === 0, errors);
} catch (error) {
  check('unexpected error: ' + (error?.stack || error), false);
} finally {
  server.close();
  window.close();
}
finish('PRINCIPAL CURRENT-SERVER MODE');

// Principal Hub UI test: the real principal.html and its scripts in jsdom,
// talking over HTTP to the real server on PGlite. Signs in, opens every
// section, and adds a teacher and a student through the forms.
//   cd tests && npm install && npm run test:principal-ui
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { createChecker, createDatabase, startServer, repo } from './support.mjs';
import { setupPrincipal } from '../server/scripts/principal.js';

const { check, finish } = createChecker();
const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;
const printed = await setupPrincipal((sql, params) => db.query(sql, params), { name: 'Mrs Rao' });
const code = part => printed.find(([l]) => l.includes(part))[1];
await db.exec(`
  insert into nexora_admin.classes (name) values ('Class 8'), ('Class 9');
  insert into public.students (student_code, student_name, class_name) values ('C8-001', 'Asha Rao', 'Class 8'), ('C9-001', 'Meera Iyer', 'Class 9');
  insert into public.attendance_records (student_code, attendance_date, status) values ('C8-001', nexora_admin.school_today(), 'Present');
  insert into public.student_marks (student_id, exam_name, subject, marks_obtained, marks_total, created_by) values (1, 'Unit 1', 'Maths', 30, 50, gen_random_uuid());
`);
const server = await startServer(db);

const read = file => fs.readFileSync(`${repo}/${file}`, 'utf8');
const markup = read('principal.html').replace(/<script[\s\S]*?<\/script>/g, '');
const origin = 'https://codecrew-lab.github.io';
const dom = new JSDOM(markup, { url: `${origin}/nexora/principal.html`, runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
const errors = [];
window.console.error = (...args) => errors.push(args.join(' '));
window.addEventListener('error', e => errors.push(e.message));
window.addEventListener('unhandledrejection', e => errors.push(String(e.reason?.stack || e.reason)));
window.NEXORA_API_URL = server.url;
window.fetch = (url, options = {}) => fetch(url, { ...options, headers: { ...options.headers, Origin: origin } });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.HTMLElement.prototype.scrollIntoView = () => {};
// One eval: top-level const bindings (NEXORA_API_URL) must be shared.
window.eval([read('nexora-api.js'), read('principal-hub.js'), read('principal-hub-views.js')].join('\n;\n'));
window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

const $ = sel => window.document.querySelector(sel);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(25); }
  return false;
}
const type = (sel, value, root = window.document) => { const el = root.querySelector(sel); el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
const click = el => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const modalButton = text => [...window.document.querySelectorAll('.modal-foot .btn')].reverse().find(b => b.textContent.trim() === text);

try {
  console.log('sign-in screen');
  check('sign-in shown, hub hidden', await until(() => !$('#signin').hidden) && $('#app').hidden);
  type('#schoolCode', code('School'));
  type('#loginCode', code('login code'));
  type('#secretCode', 'WRONG-SECRET');
  $('#signinForm').dispatchEvent(new window.Event('submit', { cancelable: true }));
  check('wrong code: generic message, stays on sign-in', await until(() => /not correct/.test($('#signinError').textContent)) && $('#app').hidden, $('#signinError').textContent);
  check('secret field cleared after a failure', $('#secretCode').value === '');
  type('#secretCode', code('secret code'));
  $('#signinForm').dispatchEvent(new window.Event('submit', { cancelable: true }));
  check('signed in', await until(() => !$('#app').hidden), $('#signinError').textContent);
  check('codes not kept in storage', !JSON.stringify({ ...window.localStorage }).includes(code('secret code')) && !JSON.stringify({ ...window.sessionStorage }).includes(code('secret code')));
  check('only the session token is in sessionStorage', /^[0-9a-f]{64}$/.test(window.sessionStorage.getItem('nexora-principal-token') || ''));
  check('principal name shown', $('#userName').textContent === 'Mrs Rao');

  console.log('every section loads');
  const keys = ['dashboard', 'teachers', 'students', 'parents', 'attendance', 'rfid', 'academics', 'exams', 'timetable', 'announcements', 'notifications', 'reports', 'settings', 'audit'];
  check('sidebar lists every section', keys.every(k => $(`#nav a[data-view="${k}"]`)), [...window.document.querySelectorAll('#nav a')].map(a => a.dataset.view));
  for (const key of keys) {
    await window.PH.go(key);
    await sleep(50); await until(() => !$('#view .loading'), 15000); // slow machines (CI): wait until the section has loaded
    const text = $('#view').textContent;
    check(`${key} renders`, !/could not be loaded|Could not load/i.test(text) && !$('#view .loading') && $('#viewTitle').textContent.length > 0, text.slice(0, 200));
  }
  await window.PH.go('dashboard');
  // The dashboard numbers count up to their value.
  const studentsMetric = () => $('#view .metric[data-go="students"] .metric-value');
  check('dashboard shows live numbers', await until(() => studentsMetric()?.textContent.trim() === '2', 15000), studentsMetric()?.textContent);
  click($('#view .metric[data-go="students"]'));
  check('a statistic opens its section', await until(() => window.PH.current === 'students'));

  console.log('add a teacher through the form');
  await window.PH.go('teachers');
  click($('#tAdd'));
  await until(() => $('#tf'));
  type('#tf [name=full_name]', 'Anita Desai');
  type('#tf [name=phone]', '+91 98765 43210');
  [...window.document.querySelectorAll('#tf input[name=classes]')].find(i => i.value === 'Class 8').checked = true;
  type('#tf [name=new_subjects]', 'Maths');
  click(modalButton('Create teacher'));
  check('credentials shown once after creating', await until(() => window.document.querySelectorAll('.credential strong').length === 3), [...window.document.querySelectorAll('.modal-error')].map(e => e.textContent));
  const shown = [...window.document.querySelectorAll('.credential strong')].map(s => s.textContent);
  const teacher = (await q("select login_code, access_code, classes, subjects from nexora_admin.teachers where full_name = 'Anita Desai'"))[0];
  check('teacher saved with the codes shown', teacher && shown.includes(teacher.login_code) && shown.includes(teacher.access_code) && teacher.classes[0] === 'Class 8' && teacher.subjects[0] === 'Maths', { shown, teacher });
  let r = await fetch(`${server.url}/api/auth/teacher-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login_code: teacher.login_code, access_code: teacher.access_code }) });
  check('the new teacher can sign in to the teacher portal', r.status === 200);
  click(modalButton('Done'));
  await window.PH.go('teachers');
  await until(() => /Anita Desai/.test($('#tTable')?.textContent || ''), 15000);
  check('teacher listed', /Anita Desai/.test($('#tTable').textContent));
  check('access code hidden until asked', !$('#tTable').textContent.includes(teacher.access_code));
  $('#tShowCodes').checked = true;
  $('#tShowCodes').dispatchEvent(new window.Event('change'));
  check('principal can show the access code', $('#tTable').textContent.includes(teacher.access_code));

  console.log('add a student through the form');
  await window.PH.go('students');
  click($('#sAdd'));
  await until(() => $('#sf'));
  type('#sf [name=student_name]', 'Kiran Patel');
  $('#sf [name=class_name]').value = 'Class 9';
  click(modalButton('Add student'));
  check('student login shown', await until(() => window.document.querySelectorAll('.credential strong').length === 2), [...window.document.querySelectorAll('.modal-error')].map(e => e.textContent));
  check('student saved with a login', (await q("select auth_user_id is not null as ok from public.students where student_name = 'Kiran Patel'"))[0]?.ok);
  click(modalButton('Done'));

  console.log('theme and sign-out');
  const before = window.document.documentElement.getAttribute('data-theme');
  click($('#app [data-theme-toggle]'));
  check('theme toggles', window.document.documentElement.getAttribute('data-theme') !== before);
  click($('#signOut'));
  await until(() => modalButton('Sign out'));
  click(modalButton('Sign out'));
  check('signed out', await until(() => !$('#signin').hidden) && !window.sessionStorage.getItem('nexora-principal-token'));
  let sessionsLeft = 1; for (let i = 0; i < 100 && sessionsLeft; i++) { sessionsLeft = (await q('select count(*)::int as n from nexora_admin.sessions'))[0].n; if (sessionsLeft) await sleep(100); } // sign-out may still be on its way
  check('server session ended', (await q('select count(*)::int as n from nexora_admin.sessions'))[0].n === 0);
  check('no script errors', errors.length === 0, errors);
  check('no server errors', server.errors.length === 0, server.errors);
} catch (error) {
  check('unexpected error: ' + (error?.stack || error), false);
} finally {
  await server.close();
  window.close();
}
finish('PRINCIPAL UI');

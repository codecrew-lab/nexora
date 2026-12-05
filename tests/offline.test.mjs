// Offline test: the real API client (nexora-api.js) and Principal Hub in jsdom,
// with the network switched off and on. Reads come from the data saved on the
// device; table changes made offline are queued and sent when back online.
//   cd tests && npm install && node offline.test.mjs
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { createChecker, createDatabase, startServer, repo } from './support.mjs';
import { setupPrincipal } from '../server/scripts/principal.js';

const { check, finish } = createChecker();
const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;
await db.exec(`insert into public.students (student_code, student_name, class_name) values ('C8-001', 'Asha Rao', 'Class 8'), ('C8-002', 'Vikram Shah', 'Class 8');`);
const printed = await setupPrincipal((sql, params) => db.query(sql, params), { name: 'Mrs Rao' });
const code = part => printed.find(([l]) => l.includes(part))[1];
const server = await startServer(db);
const read = file => fs.readFileSync(`${repo}/${file}`, 'utf8');
const origin = 'http://localhost:3000';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (cond, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(30); } return false; };

// A page whose network can be switched off.
function openPage(page, markup = '<!doctype html><html><body></body></html>') {
  const dom = new JSDOM(markup, { url: `${origin}/${page}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const net = { online: true };
  window.NEXORA_API_URL = server.url;
  window.fetch = (url, options = {}) => (net.online ? fetch(url, { ...options, headers: { ...options.headers, Origin: origin } }) : Promise.reject(new TypeError('Failed to fetch')));
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  return { window, net, dom };
}

let teacherWindow;
try {
  console.log('teacher portal data offline');
  const t = openPage('teacher.html');
  teacherWindow = t.window;
  t.window.eval(read('nexora-api.js') + '\n;window.__c = nexoraClient;');
  const client = t.window.__c;
  let r = await client.auth.signInWithTeacherCodes({ loginCode: 'LOGIN-CODE', accessCode: 'ACCESS-CODE' });
  check('teacher signed in', !r.error, r.error);
  r = await client.from('students').select('student_code,student_name').order('student_code');
  check('roster loaded online', r.data?.length === 2);
  t.net.online = false;
  r = await client.from('students').select('student_code,student_name').order('student_code');
  check('roster shown offline from saved data', r.data?.length === 2 && !r.error, r);
  check('offline pill shown', /Offline · showing data saved/.test(t.window.document.getElementById('nexoraOfflinePill')?.textContent || ''));
  r = await client.from('students').select('id').eq('class_name', 'Class 9');
  check('a read never made before fails offline', r.error?.message === 'Failed to fetch');
  r = await client.from('attendance_records').insert({ student_code: 'C8-001', attendance_date: '2026-12-01', status: 'Present' });
  check('attendance marked offline is queued', !r.error, r);
  r = await client.from('attendance_records').insert({ student_code: 'C8-002', attendance_date: '2026-12-01', status: 'Absent' });
  check('pill counts waiting changes', /2 changes will sync/.test(t.window.document.getElementById('nexoraOfflinePill').textContent));
  check('nothing reached the server yet', (await q('select count(*)::int as n from public.attendance_records'))[0].n === 0);
  r = await client.functions.invoke('student-enroll', { body: { student_name: 'X', class_name: 'Class 8', password: 'long-password-1' } });
  check('server functions still need a connection', r.error?.message === 'Failed to fetch');
  t.net.online = true;
  t.window.dispatchEvent(new t.window.Event('online'));
  check('queued changes sent when back online', await until(async () => (await q('select count(*)::int as n from public.attendance_records'))[0].n === 2));
  check('sent in order with the teacher as author', (await q("select status from public.attendance_records order by id"))[0].status === 'Present'
    && (await q("select count(*)::int as n from public.attendance_records where marked_by is not null"))[0].n === 2);
  check('pill gone after syncing', await until(() => !t.window.document.getElementById('nexoraOfflinePill')));

  console.log('a refused offline change does not block the rest');
  t.net.online = false;
  await client.from('attendance_records').insert({ student_code: 'C8-001', attendance_date: '2026-12-01', status: 'Present' }); // duplicate: refused later
  await client.from('attendance_records').insert({ student_code: 'C8-001', attendance_date: '2026-12-02', status: 'Leave' });
  let refused = 0;
  t.window.addEventListener('nexora-sync-refused', () => { refused++; });
  t.net.online = true;
  t.window.dispatchEvent(new t.window.Event('online'));
  check('the good change still synced', await until(async () => (await q("select count(*)::int as n from public.attendance_records where attendance_date = '2026-12-02'"))[0].n === 1));
  check('the refused one is reported', await until(() => refused === 1 && /refused by the server/.test(t.window.document.getElementById('nexoraOfflinePill')?.textContent || '')));

  console.log('saved data is removed at sign-out');
  await client.auth.signOut();
  t.net.online = false;
  r = await client.from('students').select('student_code,student_name').order('student_code');
  check('no saved data after sign-out', Boolean(r.error));

  console.log('parent report offline');
  const p = openPage('parent.html');
  p.window.eval(read('nexora-api.js') + '\n;window.__c = nexoraClient;');
  r = await p.window.__c.functions.invoke('parent-report', { body: { student_code: 'C8-001' } });
  check('report loaded online', r.data?.success === true);
  p.net.online = false;
  r = await p.window.__c.functions.invoke('parent-report', { body: { student_code: 'C8-001' } });
  check('report shown offline', r.data?.success === true && r.data.student.student_name === 'Asha Rao', r);

  console.log('Principal Hub offline');
  const h = openPage('principal.html', read('principal.html').replace(/<script[\s\S]*?<\/script>/g, ''));
  const errors = [];
  h.window.addEventListener('error', e => errors.push(e.message));
  h.window.NEXORA_PRINCIPAL_SIGNIN = 'principal';
  h.window.eval(['vendor/bcrypt.js', 'nexora-api.js', 'principal-legacy.js', 'principal-staff.js', 'principal-hub.js', 'principal-hub-views.js'].map(read).join('\n;\n'));
  h.window.document.dispatchEvent(new h.window.Event('DOMContentLoaded'));
  const $ = sel => h.window.document.querySelector(sel);
  await until(() => !$('#signin').hidden);
  for (const [sel, value] of [['#schoolCode', code('School')], ['#loginCode', code('login code')], ['#secretCode', code('secret code')]]) $(sel).value = value;
  $('#signinForm').dispatchEvent(new h.window.Event('submit', { cancelable: true }));
  check('hub signed in', await until(() => !$('#app').hidden));
  await h.window.PH.go('students');
  await sleep(200);
  h.net.online = false;
  await h.window.PH.go('rfid');
  await sleep(200);
  check('a section never opened shows a clear offline message', /offline/i.test($('#view').textContent), $('#view').textContent.slice(0, 160));
  await h.window.PH.go('students');
  await sleep(300);
  check('a section opened before shows its saved data offline', /Asha Rao/.test($('#view').textContent), $('#view').textContent.slice(0, 160));
  let change = null;
  try { await h.window.PH.api('student-save', { student_name: 'X', class_name: 'Class 8' }); } catch (error) { change = error; }
  check('hub changes say they need a connection', change?.code === 'offline' && /nothing was changed/.test(change.message));
  check('no page errors', errors.length === 0, errors);
  h.window.close();
  p.window.close();
} catch (error) {
  check('unexpected error: ' + (error?.stack || error), false);
} finally {
  teacherWindow?.close();
  await server.close();
}
finish('OFFLINE');

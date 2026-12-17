// Teacher messages and parent requests: the teacher posts "From your teacher"
// messages (public.announcements, row-level security decides) and answers
// parent requests (/api/functions/teacher-requests). Runs the real server on
// PGlite over HTTP.
//   cd tests && npm install && npm run test:messages
import bcrypt from '../server/node_modules/bcryptjs/index.js';
import { createChecker, createDatabase, startServer } from './support.mjs';

const { check, finish } = createChecker();
const db = await createDatabase();
const q = async (sql, params) => (await db.query(sql, params)).rows;

const ASHA_ID = '33333333-3333-4333-8333-333333333333';
await db.query(
  `insert into auth.users (id, email, encrypted_password, raw_app_meta_data, raw_user_meta_data) values
     ($1, 'c8-101@students.pulse.app', $2, '{"role":"student"}', '{"display_name":"Asha Rao"}')`,
  [ASHA_ID, bcrypt.hashSync('asha-password-1', 10)]);
await db.exec(`insert into public.students (student_code, student_name, class_name, auth_user_id) values
  ('C8-101', 'Asha Rao', 'Class 8', '${ASHA_ID}'), ('C9-201', 'Dev Kapoor', 'Class 9', null)`);

const server = await startServer(db);
const ORIGIN = 'http://localhost:3000';
const post = async (path, body, token) => {
  const response = await fetch(server.url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  let payload = null;
  try { payload = await response.json(); } catch {}
  return { status: response.status, payload };
};
const table = (token, request) => post('/api/db/query', { columns: '*', filters: [], order: [], ...request }, token);

try {
  const teacher = (await post('/api/auth/teacher-login', { login_code: 'LOGIN-CODE', access_code: 'ACCESS-CODE' })).payload?.access_token;
  check('teacher signs in with the login code and access code', typeof teacher === 'string');
  const student = (await post('/api/auth/login', { email: 'c8-101@students.pulse.app', password: 'asha-password-1' })).payload?.access_token;
  check('student signs in', typeof student === 'string');

  // ------------------------------------------------------------ messages
  const posted = await table(teacher, { table: 'announcements', action: 'insert', returning: 'id',
    values: { title: 'Science Fair on Friday', body: 'Bring your models by 9 am.', audience: ['students', 'parents'], class_name: 'Class 8', pinned: true, published: true, created_by_name: 'Teacher' } });
  check('teacher posts a message', posted.status === 200 && posted.payload?.data?.[0]?.id, posted);
  const id = posted.payload?.data?.[0]?.id;
  await table(teacher, { table: 'announcements', action: 'insert',
    values: { title: 'Class 9 trip', body: 'Permission slips due Monday.', audience: ['students', 'parents'], class_name: 'Class 9', published: true, created_by_name: 'Teacher' } });

  const list = await table(teacher, { table: 'announcements', action: 'select', columns: 'id,title,pinned,published', order: [{ column: 'id', ascending: true }] });
  check('teacher lists every posted message', list.payload?.data?.length === 2, list.payload);

  const mine = await post('/api/rpc/nexora_school_content', {}, student);
  const titles = (mine.payload?.data?.announcements || []).map(a => a.title);
  check('student sees the message for their class', titles.includes('Science Fair on Friday'), mine.payload);
  check('student does not see another class\'s message', !titles.includes('Class 9 trip'), titles);

  const parent = await post('/api/functions/parent-report', { student_code: 'C8-101' });
  check('parent sees the message', (parent.payload?.announcements || []).some(a => a.title === 'Science Fair on Friday'), parent.payload?.announcements);

  const studentWrite = await table(student, { table: 'announcements', action: 'insert', values: { title: 'Fake', body: 'Not allowed', audience: ['students'], published: true } });
  check('a student cannot post a message', studentWrite.status >= 400, studentWrite);

  await table(teacher, { table: 'announcements', action: 'update', values: { published: false }, filters: [{ column: 'id', op: 'eq', value: id }] });
  const hidden = await post('/api/rpc/nexora_school_content', {}, student);
  check('a hidden message leaves the student portal', Array.isArray(hidden.payload?.data?.announcements) && !hidden.payload.data.announcements.some(a => a.id === id), hidden.payload);
  await table(teacher, { table: 'announcements', action: 'delete', filters: [{ column: 'id', op: 'eq', value: id }] });
  check('teacher deletes a message', (await q('select count(*)::int as n from public.announcements where id = $1', [id]))[0].n === 0);

  // ------------------------------------------------------------ parent requests
  const sent = await post('/api/functions/parent-request', { student_code: 'C8-101', parent_name: 'Meena Rao', contact: '98450 00000', subject: 'Leave on Monday', message: 'Asha has a family function.' });
  check('parent sends a request', sent.status === 200 && sent.payload?.ok, sent);

  const noAuth = await post('/api/functions/teacher-requests', { action: 'list' });
  check('requests need a teacher sign-in', noAuth.status === 401, noAuth);
  const asStudent = await post('/api/functions/teacher-requests', { action: 'list' }, student);
  check('a student cannot read parent requests', asStudent.status === 403, asStudent);

  const requests = await post('/api/functions/teacher-requests', { action: 'list' }, teacher);
  const request = requests.payload?.requests?.[0];
  check('teacher lists parent requests', requests.status === 200 && request?.subject === 'Leave on Monday' && request?.student_name === 'Asha Rao', requests.payload);

  const bad = await post('/api/functions/teacher-requests', { action: 'reply', id: request?.id, status: 'closed', response: 'x' }, teacher);
  check('an unknown status is refused', bad.status === 400, bad);
  const missing = await post('/api/functions/teacher-requests', { action: 'reply', id: 999999, status: 'resolved', response: 'x' }, teacher);
  check('a missing request is refused', missing.status === 404, missing);

  const reply = await post('/api/functions/teacher-requests', { action: 'reply', id: request?.id, status: 'resolved', response: 'Approved. Enjoy the function.' }, teacher);
  check('teacher replies and resolves', reply.status === 200 && reply.payload?.request?.status === 'resolved', reply);

  const after = await post('/api/functions/parent-report', { student_code: 'C8-101' });
  const seen = (after.payload?.requests || []).find(r => r.id === request?.id);
  check('parent sees the reply', seen?.response === 'Approved. Enjoy the function.' && seen?.status === 'resolved', after.payload?.requests);
  check('the reply is marked as from the teacher', (await q('select responded_by from nexora_admin.parent_messages where id = $1', [request?.id]))[0]?.responded_by === 'Teacher');

  check('no server errors were logged', server.errors.length === 0, server.errors);
} finally {
  await server.close();
}
finish('TEACHER MESSAGES');

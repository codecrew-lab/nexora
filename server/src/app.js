// NEXORA API: everything the portals and RFID readers need from the server.
//
//   POST /api/auth/login            student sign-in (e-mail + password)
//   POST /api/auth/teacher-login    teacher sign-in (login code + access code)
//   POST /api/auth/refresh          new access token for a live session
//   POST /api/auth/logout           end a session
//   POST /api/db/query              table read/write, as the caller's database role
//   POST /api/rpc/<function>        call a public.<function>, as the caller's role
//   POST /api/functions/parent-report            parent view by student code
//   POST /api/functions/student-account-manager  teacher sets a student password
//   POST /api/functions/student-enroll           teacher adds a student, login and RFID card
//   POST /api/functions/push-notify              notification subscribe / unsubscribe / teacher broadcast
//   POST /api/functions/resource-download        a published school file, for the portal user it is addressed to
//   POST /api/functions/parent-request           a parent sends a request to the school (by student code)
//   POST /api/functions/teacher-requests         the school's teacher account lists and answers parent requests
//   POST /api/principal/login        Principal Hub sign-in (school code + login code + secret code)
//   POST /api/principal/<action>     Principal Hub actions (nexora_admin.a_<action> in the database)
//   POST /api/rfid/attendance       RFID readers (device secret, not browsers)
//   GET  /healthz
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { ApiError, toApiError } from './errors.js';
import {
  TEACHER_EMAIL, endSession, hashPassword, isTeacher, loadUser, refreshSession, safeEqual,
  signInAsEmail, signInWithPassword, verifyJwt,
} from './auth.js';
import { FUNCTION_LOOKUP_SQL, buildRpcQuery, buildTableQuery, describeFunctions, ident } from './query.js';

const MAX_BODY_BYTES = 1024 * 1024;
// Compared against when no teacher matches, at the cost the Admin Hub hashes
// teacher access codes with, so a wrong code takes as long as a right one.
const DUMMY_CODE_HASH = bcrypt.hashSync('nexora-no-such-teacher', 10);
const FUNCTION_CACHE_MS = 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;

// In-memory attempt counter. It is per process: put a proxy or WAF rate limit
// in front as well if the server is ever scaled to several instances.
function createLimiter(max) {
  const buckets = new Map();
  const live = key => {
    const bucket = buckets.get(key);
    if (bucket && bucket.resetAt > Date.now()) return bucket;
    buckets.delete(key);
    return null;
  };
  return {
    blocked: key => (live(key)?.count ?? 0) >= max,
    hit(key) {
      const bucket = live(key);
      if (bucket) bucket.count += 1;
      else {
        if (buckets.size > 5000) for (const [k, v] of buckets) if (v.resetAt <= Date.now()) buckets.delete(k);
        buckets.set(key, { count: 1, resetAt: Date.now() + WINDOW_MS });
      }
    },
    clear: key => buckets.delete(key),
  };
}

async function readJson(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, 'payload_too_large', 'Request body is too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_json', 'Invalid JSON body.');
  }
}

export function createApp({ db, config, log = console, push = null }) {
  const allowedOrigins = new Set(config.allowedOrigins);
  const teacherLimiter = createLimiter(5);
  const studentLimiter = createLimiter(10);
  const parentLimiter = createLimiter(8);
  const pushLimiter = createLimiter(20);
  const principalLimiter = createLimiter(5);
  const stepUpLimiter = createLimiter(8);
  const parentRequestLimiter = createLimiter(10);
  const functionCache = new Map();

  // Behind a reverse proxy the caller's address is the LAST X-Forwarded-For
  // entry: the proxy appends it, and anything before it was supplied by the
  // caller and can be forged to dodge the rate limits. Some proxies (Azure App
  // Service) add the port, which must not make every request look new.
  const clientIp = req => {
    let forwarded = '';
    if (config.trustProxy) {
      const entries = String(req.headers['x-forwarded-for'] || '').split(',').map(entry => entry.trim()).filter(Boolean);
      forwarded = (entries[entries.length - 1] || '')
        .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')        // [2001:db8::1]:443
        .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');   // 203.0.113.5:443
    }
    return forwarded || req.socket?.remoteAddress || 'unknown';
  };

  const send = (res, status, body, headers = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...res.nexoraCors,
      ...headers,
    });
    res.end(text);
  };

  const sendError = (res, error) => send(res, error.status, {
    error: { message: error.message, code: error.code, details: error.details, hint: error.hint },
  });

  // Who is calling. No token means the `anon` database role.
  function requestContext(req) {
    const header = req.headers.authorization || '';
    const token = header.replace(/^Bearer\s+/i, '');
    if (!token) return { role: 'anon', claims: { role: 'anon' } };
    return { role: 'authenticated', claims: verifyJwt(token, config.jwtSecret) };
  }

  // The same, refusing tokens whose session has been ended (sign-out, a new
  // password, or the principal deactivating the account), so that takes
  // effect at once rather than when the one-hour token runs out.
  async function liveContext(req) {
    const context = requestContext(req);
    const sessionId = context.claims?.session_id;
    if (context.role === 'authenticated' && typeof sessionId === 'string') {
      const { rows } = await db.run(null, query => query(
        `select 1 from auth.nexora_sessions where id::text = $1 and expires_at > now()`, [sessionId]));
      if (!rows.length) throw new ApiError(401, 'session_revoked', 'Your session has ended. Please sign in again.');
    }
    return context;
  }

  // School switches set in the Principal Hub (Settings → Portals).
  async function portalSettings() {
    const { rows } = await db.run(null, query => query("select value from nexora_admin.settings where key = 'portal'"));
    return rows[0]?.value ?? {};
  }

  async function lookupFunction(name) {
    const cached = functionCache.get(name);
    if (cached && cached.expires > Date.now()) return cached.overloads;
    const { rows } = await db.run(null, query => query(FUNCTION_LOOKUP_SQL, [name]));
    const overloads = describeFunctions(rows);
    functionCache.set(name, { overloads, expires: Date.now() + FUNCTION_CACHE_MS });
    return overloads;
  }

  // ------------------------------------------------------------------ auth
  async function login(req, res, body) {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password || email.length > 320 || password.length > 200) {
      throw new ApiError(400, 'invalid_credentials', 'Invalid login credentials');
    }
    // Keyed on the account as well as the address: a whole school usually
    // shares one public IP, and one student's typos must not lock out the rest.
    const key = `${clientIp(req)}|${email}`;
    if (studentLimiter.blocked(key)) {
      throw new ApiError(429, 'too_many_attempts', 'Too many attempts. Please wait 15 minutes and try again.');
    }
    const session = await signInWithPassword(db, config.jwtSecret, email, password);
    if (!session) {
      studentLimiter.hit(key);
      if (email.endsWith('@teachers.nexora.local')) await logTeacherSignIn({ email }, false, 'wrong access code', req);
      throw new ApiError(400, 'invalid_credentials', 'Invalid login credentials');
    }
    studentLimiter.clear(key);
    const role = session.user?.app_metadata?.role;
    const portal = await portalSettings().catch(() => ({}));
    const closed = (role === 'student' && portal.student_portal === false) || (role === 'teacher' && portal.teacher_portal === false);
    if (closed) {
      await endSession(db, session.refresh_token);
      throw new ApiError(403, 'portal_closed', `The school has switched off the ${role} portal for now. Please contact the school.`);
    }
    if (email.endsWith('@teachers.nexora.local')) await logTeacherSignIn({ email }, true, 'password sign-in', req);
    send(res, 200, session);
  }

  // Teacher sign-ins, for the principal's view of teacher activity. Never
  // allowed to break a sign-in.
  async function logTeacherSignIn(who, success, reason, req) {
    try {
      await db.run(null, query => query(
        `insert into nexora_admin.teacher_sign_ins (teacher_id, teacher_code, success, reason, ip)
         select t.id, t.teacher_code, $3, $4, $5 from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id
         where ($1::text is not null and t.login_code = $1) or ($2::text is not null and lower(u.email) = lower($2)) limit 1`,
        [who.loginCode ?? null, who.email ?? null, success, reason, clientIp(req)]));
    } catch (error) {
      log.error('Could not record a teacher sign-in:', error?.message || error);
    }
  }

  async function teacherLogin(req, res, body) {
    const ip = clientIp(req);
    if (teacherLimiter.blocked(ip)) {
      throw new ApiError(429, 'too_many_attempts', 'Too many attempts. Please wait 15 minutes and try again.');
    }
    const loginCode = typeof body.login_code === 'string' ? body.login_code.trim() : '';
    const accessCode = typeof body.access_code === 'string' ? body.access_code : '';
    const sharedConfigured = Boolean(config.teacherLoginCode && config.teacherAccessCode);
    if ((await portalSettings().catch(() => ({}))).teacher_portal === false) {
      throw new ApiError(403, 'portal_closed', 'The school has switched off the teacher portal for now. Please contact the principal.');
    }

    // 1. The shared teacher codes from the server environment.
    if (sharedConfigured) {
      // Compare both before deciding, so timing does not reveal which was wrong.
      const loginOk = safeEqual(loginCode, config.teacherLoginCode);
      const accessOk = safeEqual(accessCode, config.teacherAccessCode);
      if (loginOk && accessOk) {
        teacherLimiter.clear(ip);
        // Only the existing teacher account is signed in. Nothing is created here.
        const session = await signInAsEmail(db, config.jwtSecret, TEACHER_EMAIL);
        if (!session) {
          throw new ApiError(404, 'teacher_account_missing', 'The existing teacher account was not found. Contact the school administrator.');
        }
        return send(res, 200, session);
      }
    }

    // 2. An individual teacher account created in the Admin Hub.
    const code = loginCode.toUpperCase();
    const teacher = /^[A-Z0-9-]{6,40}$/.test(code) ? (await db.run(null, query => query(
      `select t.access_code_hash, t.status, u.email from nexora_admin.teachers t join auth.users u on u.id = t.auth_user_id
       where t.login_code = $1 and u.deleted_at is null`, [code]))).rows[0] : null;
    const accessOk = await bcrypt.compare(accessCode.trim().toUpperCase().slice(0, 100), teacher?.access_code_hash || DUMMY_CODE_HASH);
    if (teacher && accessOk && teacher.status === 'active') {
      const session = await signInAsEmail(db, config.jwtSecret, teacher.email);
      if (session) {
        teacherLimiter.clear(ip);
        await logTeacherSignIn({ loginCode: code }, true, 'login code', req);
        return send(res, 200, session);
      }
    }
    if (teacher) {
      await logTeacherSignIn({ loginCode: code }, false, !accessOk ? 'wrong access code' : `account ${teacher.status}`, req);
      // Only someone holding the right codes learns the account is switched off.
      if (accessOk) {
        teacherLimiter.hit(ip);
        throw new ApiError(403, 'account_disabled', teacher.status === 'suspended'
          ? 'This teacher account is suspended. Please contact the principal.'
          : 'This teacher account is not active. Please contact the principal.');
      }
    }

    if (!sharedConfigured) {
      const { rows } = await db.run(null, query => query('select 1 from nexora_admin.teachers where active limit 1'));
      if (!rows.length) {
        log.error('Teacher sign-in has no shared codes (TEACHER_LOGIN_CODE / TEACHER_ACCESS_CODE) and no teacher accounts.');
        throw new ApiError(503, 'not_configured', 'Teacher sign-in is not configured yet.');
      }
    }
    teacherLimiter.hit(ip);
    throw new ApiError(401, 'invalid_credentials', 'The login details are incorrect.');
  }

  async function refresh(req, res, body) {
    const token = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    const session = token ? await refreshSession(db, config.jwtSecret, token) : null;
    if (!session) throw new ApiError(401, 'session_expired', 'Your session has ended. Please sign in again.');
    send(res, 200, session);
  }

  async function logout(req, res, body) {
    if (typeof body.refresh_token === 'string' && body.refresh_token) await endSession(db, body.refresh_token);
    send(res, 200, { success: true });
  }

  // ------------------------------------------------------------------ data
  async function tableQuery(req, res, body) {
    const context = await liveContext(req);
    const built = buildTableQuery(body);
    if (built.empty) return send(res, 200, built.hasBody ? '{"data":[]}' : '{"data":null}');
    const result = await db.run(context, query => query(built.sql, built.params));
    send(res, 200, built.hasBody ? `{"data":${result.rows[0].body}}` : '{"data":null}');
  }

  async function rpc(req, res, body, name) {
    // The Principal Hub's entry point is reached only through /api/principal,
    // which adds rate limits and hashing (browser roles cannot run it anyway).
    if (/^nexora_admin/i.test(name)) throw new ApiError(404, 'PGRST202', `Could not find the function public.${name} in the schema cache`);
    const context = await liveContext(req);
    ident(name, 'function');
    const overloads = await lookupFunction(name);
    if (!overloads.length) {
      throw new ApiError(404, 'PGRST202', `Could not find the function public.${name} in the schema cache`);
    }
    const built = buildRpcQuery(name, body, overloads);
    const result = await db.run(context, query => query(built.sql, built.params));
    send(res, 200, `{"data":${result.rows[0]?.body ?? 'null'}}`);
  }

  // ------------------------------------------------------- server functions
  const jsonRows = async (query, sql, params) =>
    (await query(`select coalesce(json_agg(row_to_json(q)), '[]'::json)::text as body from (${sql}) q`, params)).rows[0].body;

  // Parents have no account: the teacher-issued student code is the credential.
  async function parentReport(req, res, body) {
    const ip = clientIp(req);
    if (parentLimiter.blocked(ip)) {
      return send(res, 429, { error: 'Too many attempts. Please wait 15 minutes and try again.' });
    }
    parentLimiter.hit(ip);

    const code = typeof body.student_code === 'string' ? body.student_code.trim().toUpperCase() : '';
    if (!/^[A-Z0-9-]{4,40}$/.test(code)) {
      return send(res, 200, { success: false, error: 'Invalid student code. Please check it with the teacher.' });
    }

    try {
      const report = await db.run(null, async query => {
        // What the school lets parents see (Admin Hub → Settings → Portals).
        const portal = (await query("select value from nexora_admin.settings where key = 'portal'")).rows[0]?.value ?? {};
        if (portal.parent_code_access === false) return { closed: true };
        const show = name => portal[name] !== false;
        const students = JSON.parse(await jsonRows(query,
          `select student_name, class_name, student_code, study_hours, teacher_request, areas_to_improve
           from public.students where student_code = $1 and archived_at is null limit 2`, [code]));
        await query('insert into nexora_admin.parent_access_log (student_code, success) values ($1, $2)', [code, students.length === 1]);
        // Keep about a year of visits.
        if (Math.random() < 0.01) await query("delete from nexora_admin.parent_access_log where created_at < now() - interval '400 days'");
        if (students.length !== 1) return null;
        // The principal can pause parent access for one child.
        if ((await query(
          `select 1 from nexora_admin.parent_access_blocks b join public.students s on s.id = b.student_id where s.student_code = $1`, [code])).rows.length) {
          return { paused: true };
        }
        const student = students[0];
        if (!show('parent_show_teacher_notes')) { student.teacher_request = null; student.areas_to_improve = null; }
        const hidden = ['attendance', 'homework', 'timetable', 'teacher_notes'].filter(name => !show('parent_show_' + name));
        const announcements = (await query('select nexora_admin.parent_announcements($1, $2)::text as body', [code, student.class_name])).rows[0].body;
        const requests = await jsonRows(query,
          `select id, subject, message, status, response, responded_at, created_at from nexora_admin.parent_messages
           where student_code = $1 order by created_at desc limit 20`, [code]);
        const resources = await jsonRows(query,
          `select id, title, description, kind, body, url, file_name, mime_type, size_bytes, folder from public.school_resources
           where published and 'parents' = any(audience) and (class_name is null or class_name = $1)
           order by folder nulls first, title limit 200`, [student.class_name]);
        const extra = `,"hidden":${JSON.stringify(hidden)},"announcements":${announcements},"resources":${resources},"requests":${requests}`;
        const attendance = !show('parent_show_attendance') ? '[]' : await jsonRows(query,
          `select attendance_date, status, created_at, marked_by, source, scanned_at, is_late
           from public.attendance_records where student_code = $1
           order by attendance_date desc limit 365`, [code]);
        const assignments = !show('parent_show_homework') ? '[]' : await jsonRows(query,
          `select id, title, subject, due_date, target_code
           from public.assignments where target_code in ('ALL', $1, $2)
           order by due_date asc limit 200`, [code, `CLASS:${student.class_name}`]);
        const updates = !show('parent_show_homework') ? '[]' : await jsonRows(query,
          `select assignment_id, status, updated_at
           from public.student_updates where student_code = $1 and status in ('Completed', 'Not Completed')
           order by updated_at desc limit 500`, [code]);
        const timetable = !show('parent_show_timetable') ? '[]' : await jsonRows(query,
          `select id, day_of_week, period_type, title, start_time, end_time, room, note, subject, class_name
           from public.pulse_timetable where published and (class_name is null or class_name = $1)
           order by day_of_week asc, start_time asc`, [student.class_name]);
        return `{"success":true,"student":${JSON.stringify(student)},"attendance":${attendance},` +
          `"assignments":${assignments},"updates":${updates},"timetable":${timetable}${extra}}`;
      });
      if (report?.closed) {
        return send(res, 200, { success: false, error: 'The school has switched off parent access by student code. Please contact the school.' });
      }
      if (report?.paused) {
        return send(res, 200, { success: false, error: 'Parent access for this student is paused by the school. Please contact the school.' });
      }
      if (!report) {
        return send(res, 200, { success: false, error: 'Invalid student code. Please check the exact code with the teacher.' });
      }
      send(res, 200, report);
    } catch (error) {
      log.error('Parent report lookup failed:', error?.message || error);
      send(res, 500, { success: false, error: 'Unable to load the report right now. Please try again later.' });
    }
  }

  // Only a signed-in teacher may manage students. Returns the caller, or null
  // after sending the refusal. A bad or expired token throws 401, which the
  // portal answers by refreshing its session. The role is read from the
  // account as it is now, not from the token.
  async function requireTeacher(req, res, refusal) {
    if (!req.headers.authorization) {
      send(res, 401, { error: 'Sign in as a teacher first.' });
      return null;
    }
    const caller = await loadUser(db, (await liveContext(req)).claims.sub);
    if (!caller || !isTeacher(caller)) {
      send(res, 403, { error: refusal });
      return null;
    }
    return caller;
  }

  // Creates the student's login, or updates it, and links it to the student
  // record. The login name is <student code>@students.pulse.app.
  async function saveStudentAccount(query, record, passwordHash) {
    const email = `${String(record.student_code).trim().toLowerCase()}@students.pulse.app`;
    const role = JSON.stringify({ role: 'student' });
    const profile = JSON.stringify({ display_name: record.student_name });
    const update = (where, value, setEmail) => query(
      `update auth.users
       set encrypted_password = $2, ${setEmail ? 'email = $5,' : ''}
           email_confirmed_at = coalesce(email_confirmed_at, now()),
           raw_app_meta_data = raw_app_meta_data || $3::text::jsonb,
           raw_user_meta_data = raw_user_meta_data || $4::text::jsonb,
           updated_at = now()
       where ${where} and deleted_at is null
       returning id`,
      setEmail ? [value, passwordHash, role, profile, email] : [value, passwordHash, role, profile]);

    let accountId = null;
    if (record.auth_user_id) accountId = (await update('id = $1', record.auth_user_id, true)).rows[0]?.id ?? null;
    if (!accountId) accountId = (await update('lower(email) = lower($1)', email, false)).rows[0]?.id ?? null;
    if (!accountId) {
      accountId = (await query(
        `insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
         values ($1, $2, $3, now(), $4::text::jsonb, $5::text::jsonb) returning id`,
        [crypto.randomUUID(), email, passwordHash, role, profile])).rows[0].id;
    }
    await query('update public.students set auth_user_id = $1 where id = $2', [accountId, record.id]);
    // A new password signs the student out everywhere the old one was used.
    await query('delete from auth.nexora_sessions where user_id = $1', [accountId]);
    return accountId;
  }

  const validPassword = password => typeof password === 'string' && password.length >= 10 && password.length <= 72;

  // A teacher sets (or resets) a student's permanent password, creating the
  // student's login on first use.
  async function studentAccountManager(req, res, body) {
    if (!await requireTeacher(req, res, 'Only an authorized teacher can manage student passwords.')) return;

    const studentId = Number(body.student_id);
    if (!Number.isSafeInteger(studentId) || studentId <= 0) {
      return send(res, 400, { error: 'A valid student record is required.' });
    }
    if (!validPassword(body.password)) {
      return send(res, 400, { error: 'Password must be between 10 and 72 characters.' });
    }

    try {
      const passwordHash = await hashPassword(body.password);
      const student = await db.run(null, async query => {
        const { rows } = await query(
          'select id, student_name, student_code, auth_user_id from public.students where id = $1', [studentId]);
        if (!rows[0]) return null;
        await saveStudentAccount(query, rows[0], passwordHash);
        return rows[0];
      });
      if (!student) return send(res, 404, { error: 'Student record not found.' });
      send(res, 200, {
        success: true,
        student_name: student.student_name,
        student_code: student.student_code,
        message: 'Permanent password saved. Share it privately with the student.',
      });
    } catch (error) {
      log.error('Student account password update failed:', error?.message || error);
      send(res, 500, { error: 'Unable to update student password.' });
    }
  }

  // A teacher adds a student in one step: the student record with a new login
  // code, the login itself, and (optionally) the student's RFID card. Either
  // everything is saved or nothing is.
  //   { student_name, class_name, password, card_uid? }
  async function studentEnroll(req, res, body) {
    const teacher = await requireTeacher(req, res, 'Only an authorized teacher can add students.');
    if (!teacher) return;

    const name = typeof body.student_name === 'string' ? body.student_name.trim().replace(/\s+/g, ' ') : '';
    const className = typeof body.class_name === 'string' ? body.class_name.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > 120) return send(res, 400, { error: 'Enter the student\'s full name (up to 120 characters).' });
    if (!className || className.length > 60) return send(res, 400, { error: 'Enter the class (up to 60 characters).' });
    if (!validPassword(body.password)) return send(res, 400, { error: 'Password must be between 10 and 72 characters.' });

    const rawUid = typeof body.card_uid === 'string' ? body.card_uid.trim() : '';
    const cardUid = rawUid.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
    if (rawUid && !/^[0-9A-F]{8,20}$/.test(cardUid)) {
      return send(res, 400, { error: 'A card UID is 8 to 20 hex characters, for example 39C38E02.' });
    }

    try {
      const passwordHash = await hashPassword(body.password);
      const outcome = await db.run(null, async query => {
        let card = null;
        if (cardUid) {
          card = (await query(
            `select c.id, c.active, s.student_name from public.student_rfid_cards c
             left join public.students s on s.id = c.student_id where c.card_uid = $1 for update of c`, [cardUid])).rows[0] ?? null;
          if (card?.active) {
            return { conflict: `Card ${cardUid} already belongs to ${card.student_name || 'another student'}. Deactivate it under RFID Attendance first, or use another card.` };
          }
        }

        // Login code: the class without spaces or punctuation, plus four digits.
        const prefix = className.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20) || 'STU';
        let student = null;
        for (let attempt = 0; attempt < 12 && !student; attempt++) {
          student = (await query(
            `insert into public.students (student_name, class_name, student_code) values ($1, $2, $3)
             on conflict (student_code) do nothing
             returning id::text as id, student_name, class_name, student_code, auth_user_id`,
            [name, className, `${prefix}-${crypto.randomInt(1000, 10000)}`])).rows[0] ?? null;
        }
        if (!student) throw new Error('Could not generate a unique student code.');

        await saveStudentAccount(query, student, passwordHash);

        if (card) {
          // UIDs are unique, so a card that was used before is re-pointed.
          await query('update public.student_rfid_cards set student_id = $1, active = true where id = $2', [student.id, card.id]);
        } else if (cardUid) {
          await query('insert into public.student_rfid_cards (student_id, card_uid, created_by) values ($1, $2, $3)',
            [student.id, cardUid, teacher.id]);
        }
        return { student };
      });

      if (outcome.conflict) return send(res, 409, { error: outcome.conflict });
      send(res, 200, {
        success: true,
        student: {
          id: Number(outcome.student.id),
          student_name: outcome.student.student_name,
          class_name: outcome.student.class_name,
          student_code: outcome.student.student_code,
        },
        card_uid: cardUid || null,
      });
    } catch (error) {
      // Two teachers registering the same card at the same moment.
      if (error?.code === '23505') return send(res, 409, { error: `Card ${cardUid} was just assigned to another student. Use another card.` });
      log.error('Student enrolment failed:', error?.message || error);
      send(res, 500, { error: 'Unable to add the student. Please try again.' });
    }
  }

  // A published school file, for whoever it is addressed to:
  //   signed-in students and teachers: row-level security decides (the same rule as listing it)
  //   parents: { id, student_code }, for items addressed to parents of that student's class
  async function resourceDownload(req, res, body) {
    const resourceId = Number(body.id);
    if (!Number.isSafeInteger(resourceId) || resourceId <= 0) return send(res, 400, { error: 'Unknown file.' });
    let allowed = false;
    if (req.headers.authorization) {
      const context = await liveContext(req);
      const { rows } = await db.run(context, query => query('select id from public.school_resources where id = $1', [resourceId]));
      allowed = rows.length === 1;
    } else {
      const ip = clientIp(req);
      if (parentLimiter.blocked(ip)) return send(res, 429, { error: 'Too many attempts. Please wait 15 minutes and try again.' });
      const code = typeof body.student_code === 'string' ? body.student_code.trim().toUpperCase() : '';
      if (!/^[A-Z0-9-]{4,40}$/.test(code)) return send(res, 400, { error: 'Unknown file.' });
      const { rows } = await db.run(null, query => query(
        `select 1 from public.school_resources r, public.students s
         where r.id = $1 and s.student_code = $2 and r.published and 'parents' = any(r.audience)
           and (r.class_name is null or r.class_name = s.class_name)
           and nexora_admin.parent_access_ok(s.student_code)`, [resourceId, code]));
      allowed = rows.length === 1;
      if (!allowed) parentLimiter.hit(ip);
    }
    if (!allowed) return send(res, 404, { error: 'This file is not available to you.' });
    const { rows } = await db.run(null, query => query(
      `select r.file_name, r.mime_type, encode(f.data, 'base64') as data
       from public.school_resources r join nexora_admin.resource_files f on f.resource_id = r.id where r.id = $1`, [resourceId]));
    if (!rows[0]) return send(res, 404, { error: 'This file is not available to you.' });
    send(res, 200, rows[0]);
  }

  // Web push notifications (server/src/push.js sends them).
  //   subscribe    a student (signed in) or a parent (student code) saves this device
  //   unsubscribe  removes this device's subscriptions, by endpoint
  //   broadcast    a teacher sends a message to everyone, a class or one student
  async function pushNotify(req, res, body) {
    if (!push?.configured) return send(res, 503, { error: 'Notifications are not configured yet.' });
    const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
    const action = text(body.action, 20);
    const codeOf = value => text(value, 40).toUpperCase();

    try {
      if (action === 'subscribe') {
        const subscription = body.subscription && typeof body.subscription === 'object' ? body.subscription : {};
        const endpoint = text(subscription.endpoint, 1000);
        const p256dh = text(subscription.keys?.p256dh, 200);
        const auth = text(subscription.keys?.auth, 100);
        if (!endpoint.startsWith('https://') || p256dh.length < 20 || auth.length < 8) {
          return send(res, 400, { error: 'Invalid push subscription.' });
        }

        let studentCode;
        if (body.role === 'student') {
          // Throws 401 for a missing, bad or expired token.
          const context = await liveContext(req);
          if (context.role !== 'authenticated') return send(res, 401, { error: 'Please sign in again.' });
          const { rows } = await db.run(null, query => query(
            'select student_code from public.students where auth_user_id = $1', [context.claims.sub]));
          if (!rows[0]?.student_code) return send(res, 403, { error: 'This login is not linked to a student.' });
          studentCode = rows[0].student_code;
        } else if (body.role === 'teacher') {
          if (!await requireTeacher(req, res, 'Teacher sign-in required.')) return;
          studentCode = 'STAFF';
        } else if (body.role === 'parent') {
          // Parents have no account, so this path is open: limit guessing of codes.
          const ip = clientIp(req);
          if (pushLimiter.blocked(ip)) return send(res, 429, { error: 'Too many attempts. Please wait and try again.' });
          pushLimiter.hit(ip);
          studentCode = codeOf(body.student_code);
          const known = /^[A-Z0-9-]{4,40}$/.test(studentCode) && (await db.run(null, query => query(
            'select 1 from public.students where student_code = $1', [studentCode]))).rows.length === 1;
          if (!known) return send(res, 400, { error: 'Invalid student code.' });
        } else {
          return send(res, 400, { error: 'Unknown role.' });
        }

        await db.run(null, query => query(
          `insert into public.push_subscriptions (endpoint, p256dh, auth, role, student_code, user_agent)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (endpoint, role, student_code)
           do update set p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent, updated_at = now()`,
          [endpoint, p256dh, auth, body.role, studentCode, text(req.headers['user-agent'], 300) || null]));
        return send(res, 200, { ok: true });
      }

      if (action === 'unsubscribe') {
        // The endpoint is a long unguessable URL known only to the device and us.
        const endpoint = text(body.endpoint, 1000);
        if (!endpoint) return send(res, 400, { error: 'Missing endpoint.' });
        const params = [endpoint];
        let sql = 'delete from public.push_subscriptions where endpoint = $1';
        if (['student', 'parent', 'teacher'].includes(body.role)) { params.push(body.role); sql += ` and role = $${params.length}`; }
        const code = codeOf(body.student_code);
        if (code) { params.push(code); sql += ` and student_code = $${params.length}`; }
        await db.run(null, query => query(sql, params));
        return send(res, 200, { ok: true });
      }

      if (action === 'broadcast') {
        if (!await requireTeacher(req, res, 'Teacher sign-in required.')) return;
        const title = text(body.title, 80);
        const message = text(body.message, 300);
        if (!title || !message) return send(res, 400, { error: 'Enter a title and a message.' });
        const audience = text(body.audience, 20);
        const roles = audience === 'students' ? ['student'] : audience === 'parents' ? ['parent'] : ['student', 'parent'];
        const rows = await db.run(null, async query =>
          push.findSubscriptions(query, roles, await push.codesForTarget(query, text(body.target, 160) || 'ALL')));
        const tag = 'broadcast-' + Date.now();
        const sent = await push.deliver(rows, role => ({
          title: '🔔 ' + title,
          body: message,
          url: role === 'parent' ? 'parent.html' : 'index.html',
          tag,
        }));
        return send(res, 200, { ok: true, sent, devices: rows.length });
      }

      return send(res, 400, { error: 'Unknown action.' });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      log.error('push-notify failed:', error?.message || error);
      send(res, 500, { error: 'Notification request failed. Please try again.' });
    }
  }

  // ------------------------------------------------------------ RFID reader
  // Called by the ESP32 readers in hardware/nexora_rfid_reader.
  //   scan:      { "card_uid": "39C38E02", "device_id": "main-gate", "scanned_at": 1764213000 }
  //              scanned_at (unix seconds or ISO string) is only sent for offline replays.
  //   heartbeat: { "type": "heartbeat", "device_id": "main-gate", "firmware": "2.0.0", "rssi": -61, "queued": 0 }
  // Every outcome the reader should display (including unknown cards) is HTTP
  // 200 with a "result" field; 4xx/5xx mean the request itself failed. The
  // reader keeps 5xx and network failures queued and retries them.
  function parseScannedAt(value) {
    if (value === undefined || value === null || value === '' || value === 0) return null;
    const date = typeof value === 'number'
      ? new Date(value * 1000)
      : typeof value === 'string'
        ? new Date(/^\d+$/.test(value) ? Number(value) * 1000 : value)
        : null;
    // Ignore unset device clocks (before 2024) and garbage; server time is used instead.
    if (!date || Number.isNaN(date.getTime()) || date.getTime() < Date.UTC(2024, 0, 1)) return null;
    return date.toISOString();
  }

  const asInt = value => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null);

  async function rfidAttendance(req, res) {
    const fail = (error, status) => send(res, status, { result: 'error', error });
    if (req.method !== 'POST') return fail('Method not allowed.', 405);
    if (!config.rfidDeviceSecret || config.rfidDeviceSecret.length < 32) {
      log.error('RFID attendance is missing PULSE_RFID_DEVICE_SECRET (at least 32 characters).');
      return fail('RFID attendance is not configured.', 503);
    }
    if (!safeEqual(req.headers['x-pulse-device-secret'] ?? '', config.rfidDeviceSecret)) {
      return fail('Unauthorized device.', 401);
    }

    let body;
    try {
      body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    } catch {
      return fail('Invalid JSON body.', 400);
    }

    const deviceId = typeof body.device_id === 'string' ? body.device_id : (req.headers['x-pulse-device-id'] ?? null);

    if (body.type === 'heartbeat') {
      try {
        const { rows } = await db.run(null, query => query(
          'select public.rfid_device_heartbeat($1, $2, $3, $4)::text as body',
          [deviceId, typeof body.firmware === 'string' ? body.firmware : null, asInt(body.rssi), asInt(body.queued) ?? 0]));
        return send(res, 200, rows[0].body);
      } catch (error) {
        log.error('RFID heartbeat failed:', error?.message || error);
        return fail('Heartbeat could not be recorded.', 500);
      }
    }

    if (typeof body.card_uid !== 'string') return fail('card_uid is required.', 400);
    const cardUid = body.card_uid.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
    if (!/^[0-9A-F]{8,20}$/.test(cardUid)) return fail('Invalid card UID format.', 400);

    try {
      const { rows } = await db.run(null, query => query(
        'select public.record_rfid_scan($1, $2, $3::timestamptz)::text as body',
        [cardUid, deviceId, parseScannedAt(body.scanned_at)]));
      return send(res, 200, rows[0].body);
    } catch (error) {
      if (error?.code === '22023') return fail(error.message, 400);
      // 42883: the function does not exist yet (migration not applied).
      log.error('RFID attendance processing failed:', error?.code, error?.message);
      return fail('Attendance could not be recorded.', error?.code === '42883' ? 503 : 500);
    }
  }

  // ------------------------------------------------------ parent requests
  // A parent (by student code) sends a request to the school; the principal
  // answers it in the Principal Hub and the reply shows in the parent portal.
  //   { student_code, parent_name, contact?, subject, message }
  async function parentRequest(req, res, body) {
    const ip = clientIp(req);
    if (parentRequestLimiter.blocked(ip)) return send(res, 429, { error: 'Too many requests from this device. Please wait and try again later.' });
    const text = (value, max) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max + 1) : '');
    const code = text(body.student_code, 40).toUpperCase();
    const name = text(body.parent_name, 120);
    const contact = text(body.contact, 200);
    const subject = text(body.subject, 160);
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2001) : '';
    if (!/^[A-Z0-9-]{4,40}$/.test(code)) return send(res, 400, { error: 'Invalid student code.' });
    if (name.length < 2 || name.length > 120) return send(res, 400, { error: 'Enter your name (2 to 120 characters).' });
    if (contact.length > 200) return send(res, 400, { error: 'The contact detail is too long.' });
    if (subject.length < 2 || subject.length > 160) return send(res, 400, { error: 'Enter a subject (2 to 160 characters).' });
    if (message.length < 2 || message.length > 2000) return send(res, 400, { error: 'Write your message (up to 2000 characters).' });
    parentRequestLimiter.hit(ip);
    const saved = await db.run(null, async query => {
      const { rows } = await query(
        `select s.id from public.students s where s.student_code = $1 and nexora_admin.parent_access_ok(s.student_code)`, [code]);
      if (!rows[0]) return null;
      const open = (await query(`select count(*)::int as n from nexora_admin.parent_messages where student_code = $1 and status <> 'resolved'`, [code])).rows[0].n;
      if (open >= 5) return { busy: true };
      return (await query(
        `insert into nexora_admin.parent_messages (student_id, student_code, parent_name, contact, subject, message)
         values ($1, $2, $3, $4, $5, $6) returning id, status, created_at`,
        [rows[0].id, code, name, contact || null, subject, message])).rows[0];
    });
    if (!saved) return send(res, 400, { error: 'This student code cannot send requests. Please check it or contact the school.' });
    if (saved.busy) return send(res, 429, { error: 'You already have 5 open requests. Please wait for the school to reply.' });
    send(res, 200, { ok: true, request: saved });
  }

  // ------------------------------------------------------- Parent requests (teacher portal)
  //   POST /api/functions/teacher-requests { action: 'list' }
  //   POST /api/functions/teacher-requests { action: 'reply', id, status, response }
  // The school's teacher account (the login code + access code sign-in, the
  // same account the database lets post announcements) reads parent requests
  // and answers them. The parent sees the reply in the parent portal.
  async function teacherRequests(req, res, body) {
    const caller = await requireTeacher(req, res, 'Only the school\'s teacher account can answer parent requests.');
    if (!caller) return;
    const context = await liveContext(req);
    const allowed = await db.run(context, query => query('select public.nexora_hub_code_account() as ok'));
    if (!allowed.rows[0]?.ok) return send(res, 403, { error: 'Only the school\'s teacher account can answer parent requests.' });

    const action = typeof body.action === 'string' ? body.action : '';
    if (action === 'list') {
      const requests = await db.run(null, query => jsonRows(query,
        `select m.id, m.student_code, s.student_name, s.class_name, m.parent_name, m.contact, m.subject, m.message,
                m.status, m.response, m.responded_at, m.responded_by, m.created_at
         from nexora_admin.parent_messages m left join public.students s on s.student_code = m.student_code
         order by (m.status = 'resolved'), m.created_at desc limit 300`, []));
      return send(res, 200, { requests: JSON.parse(requests) });
    }
    if (action === 'reply') {
      const id = Number(body.id);
      const status = typeof body.status === 'string' ? body.status : '';
      const response = typeof body.response === 'string' ? body.response.trim() : '';
      if (!Number.isSafeInteger(id) || id <= 0) return send(res, 400, { error: 'Request not found.' });
      if (!['open', 'in_progress', 'resolved'].includes(status)) return send(res, 400, { error: 'Choose a status.' });
      if (response.length > 2000) return send(res, 400, { error: 'The reply is too long (2000 characters at most).' });
      const updated = await db.run(null, query => query(
        `update nexora_admin.parent_messages set status = $2,
                response = coalesce(nullif($3, ''), response),
                responded_at = case when $3 <> '' then now() else responded_at end,
                responded_by = case when $3 <> '' then 'Teacher' else responded_by end
         where id = $1 returning id, status, response, responded_at`, [id, status, response]));
      if (!updated.rows[0]) return send(res, 404, { error: 'Request not found.' });
      return send(res, 200, { ok: true, request: updated.rows[0] });
    }
    send(res, 400, { error: 'Unknown action.' });
  }

  // ------------------------------------------------------- Principal Hub
  //   POST /api/principal/login   { school_code, login_code, secret_code }
  //   POST /api/principal/<action> with "Authorization: Bearer <hub token>"
  // The actions live in the database (nexora_admin.a_<action>); this layer
  // adds per-address limits, makes and hashes credentials (so secrets never
  // need hashing in the browser) and sends phone notifications afterwards.
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const randomCode = (groups, size, prefix) => {
    const parts = prefix ? [prefix] : [];
    for (let g = 0; g < groups; g++) {
      let part = '';
      for (let i = 0; i < size; i++) part += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      parts.push(part);
    }
    return parts.join('-');
  };
  const ADMIN_STATUS = {
    admin_session_required: 401, admin_session_expired: 401, invalid_credentials: 401, invalid_code: 401,
    account_locked: 423, too_many_attempts: 429, not_configured: 503, forbidden: 403, step_up_required: 403,
    not_found: 404, conflict: 409, duplicate_teacher: 409, duplicate_exam: 409, card_in_use: 409, file_too_large: 413,
    internal_error: 500,
  };

  async function callAdmin(action, token, body) {
    const { rows } = await db.run(null, query => query(
      'select public.nexora_admin_api($1, $2, $3::text::jsonb)::text as body', [action, token, JSON.stringify(body)]));
    return JSON.parse(rows[0].body);
  }

  // Credentials the action needs, made or checked here. Returns what to show
  // the principal once.
  async function prepareCredentials(action, body) {
    const shown = {};
    if (action === 'teacher-save' && !body.id) {
      if (body.generate_teacher_code || !body.teacher_code) body.teacher_code = randomCode(1, 5, 'TCH');
      if (body.generate_login_code || !body.login_code) body.login_code = randomCode(2, 4, 'TL');
    }
    if ((action === 'teacher-save' && !body.id) || action === 'teacher-credentials') {
      if (action === 'teacher-credentials' && body.generate_login_code) body.login_code = randomCode(2, 4, 'TL');
      let code = typeof body.access_code === 'string' ? body.access_code.trim().toUpperCase() : '';
      if (body.generate_access_code || !code) code = randomCode(3, 4);
      if (!/^[!-~]{8,60}$/.test(code)) throw new ApiError(400, 'invalid_input', 'An access code is 8 to 60 letters, digits or symbols, without spaces.');
      body.access_code = code;
      body.access_code_hash = await hashPassword(code);
      shown.access_code = code;
      if (body.login_code) shown.login_code = String(body.login_code).trim().toUpperCase();
      if (body.teacher_code) shown.teacher_code = String(body.teacher_code).trim().toUpperCase();
    }
    if (['student-save', 'student-password'].includes(action) && (body.generate_password || typeof body.password === 'string')) {
      const password = body.generate_password ? randomCode(3, 4) : body.password;
      if (password.length < 10 || password.length > 72) throw new ApiError(400, 'invalid_input', 'Password must be between 10 and 72 characters.');
      body.password_hash = await hashPassword(password);
      shown.password = password;
    }
    delete body.password;
    delete body.generate_password;
    return Object.keys(shown).length ? shown : null;
  }

  async function principal(req, res, body, action) {
    if (!/^[a-z][a-z-]{1,39}$/.test(action || '')) throw new ApiError(404, 'not_found', 'Not found.');
    const ip = clientIp(req);
    const reply = result => {
      if (result?.error) return send(res, ADMIN_STATUS[result.error.code] || 400, result);
      return send(res, 200, result);
    };

    if (action === 'login') {
      if (principalLimiter.blocked(ip)) {
        throw new ApiError(429, 'too_many_attempts', 'Too many sign-in attempts. Please wait 15 minutes and try again.');
      }
      const field = name => (typeof body[name] === 'string' ? body[name].slice(0, 120) : '');
      const result = await callAdmin('auth-principal', null, {
        school_code: field('school_code'), login_code: field('login_code'), secret_code: field('secret_code'),
        ip, user_agent: String(req.headers['user-agent'] || '').slice(0, 300),
      });
      if (result.error) principalLimiter.hit(ip);
      else principalLimiter.clear(ip);
      return reply(result);
    }

    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!/^[0-9a-f]{64}$/.test(token)) {
      return send(res, 401, { error: { message: 'Please sign in to the Principal Hub.', code: 'admin_session_required' } });
    }
    if (action === 'step-up') {
      if (stepUpLimiter.blocked(ip)) throw new ApiError(429, 'too_many_attempts', 'Too many attempts. Please wait 15 minutes and try again.');
      const result = await callAdmin('step-up', token, { secret_code: typeof body.secret_code === 'string' ? body.secret_code.slice(0, 120) : '' });
      if (result.error) stepUpLimiter.hit(ip);
      return reply(result);
    }

    // Body fields the browser may not set itself.
    delete body.access_code_hash;
    delete body.password_hash;
    const credentials = await prepareCredentials(action, body);
    const result = await callAdmin(action, token, body);
    if (result.error) return reply(result);
    if (credentials) {
      // The database's answer is the truth for codes it may have normalised.
      result.credentials = { ...credentials, ...['teacher_code', 'login_code', 'access_code'].reduce((acc, key) => {
        if (result[key]) acc[key] = result[key];
        return acc;
      }, {}) };
    }

    // Phone notifications after the change is saved; a failure never undoes it.
    // Announcements honour the school's switch; direct notices and results always go.
    if (result.push) {
      try {
        result.push_result = push
          ? await push.deliverPlan(result.push, { respectAnnouncementSwitch: action === 'announcement-save' })
          : { skipped: 'Phone notifications are not configured on the server.' };
      } catch (error) {
        log.error('Principal Hub notification failed:', error?.message || error);
        result.push_result = { error: 'The change was saved, but the phone notifications could not be sent.' };
      }
    }
    if (result.push_scheduled) result.push_result = { scheduled: true };
    if (action === 'notifications-overview') result.configured = Boolean(push?.configured);
    delete result.push;
    send(res, 200, result);
  }

  // ---------------------------------------------------------------- routing
  const routes = new Map([
    ['/api/auth/login', login],
    ['/api/auth/teacher-login', teacherLogin],
    ['/api/auth/refresh', refresh],
    ['/api/auth/logout', logout],
    ['/api/db/query', tableQuery],
    ['/api/functions/parent-report', parentReport],
    ['/api/functions/student-account-manager', studentAccountManager],
    ['/api/functions/student-enroll', studentEnroll],
    ['/api/functions/push-notify', pushNotify],
    ['/api/functions/resource-download', resourceDownload],
    ['/api/functions/parent-request', parentRequest],
    ['/api/functions/teacher-requests', teacherRequests],
  ]);

  return async function handle(req, res) {
    let signedIn = false;
    try {
      const path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
      res.nexoraCors = {};

      if (path === '/healthz') {
        await db.run(null, query => query('select 1'));
        return send(res, 200, { status: 'ok' });
      }

      // Readers are not browsers: no CORS, authenticated by the device secret.
      if (path === '/api/rfid/attendance') return await rfidAttendance(req, res);

      // Browser-facing routes. No cookies are used, so the origin allowlist is
      // defence in depth: it keeps other websites from driving the API with a
      // visitor's typed-in codes. Requests without an Origin header (curl,
      // server-to-server) are not browsers and are let through.
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin)) {
        return send(res, 403, { error: { message: 'Origin not allowed.', code: 'origin_not_allowed' } });
      }
      if (origin !== undefined) {
        res.nexoraCors = {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Headers': 'authorization, content-type',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Max-Age': '600',
          'Vary': 'Origin',
        };
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, res.nexoraCors);
        return res.end();
      }

      const rpcMatch = path.match(/^\/api\/rpc\/([^/]+)$/);
      const principalMatch = path.match(/^\/api\/principal\/([^/]+)$/);
      const route = routes.get(path) || (rpcMatch ? rpc : principalMatch ? principal : null);
      if (!route) throw new ApiError(404, 'not_found', 'Not found.');
      if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Method not allowed.');
      signedIn = Boolean(req.headers.authorization);
      // Principal Hub bulk student imports can be larger than other requests.
      const body = await readJson(req, principalMatch ? 4 * MAX_BODY_BYTES : MAX_BODY_BYTES);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ApiError(400, 'invalid_json', 'The request body must be a JSON object.');
      }
      await route(req, res, body, rpcMatch?.[1] ?? principalMatch?.[1]);
    } catch (error) {
      if (res.headersSent) return res.end();
      const apiError = toApiError(error, { signedIn });
      if (apiError) {
        if (apiError.status === 503) log.error('Database unavailable:', error?.message || error);
        return sendError(res, apiError);
      }
      log.error('Unhandled request error:', error);
      sendError(res, new ApiError(500, 'internal_error', 'The server could not complete the request. Please try again.'));
    }
  };
}

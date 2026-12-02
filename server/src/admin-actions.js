// Admin Hub actions (POST /api/admin/<name>), called by admin.js after the
// session has been checked. Each action checks its own permission, validates
// its input, runs with the server's privileges and writes the audit log.
import { ApiError } from './errors.js';
import { hashPassword } from './auth.js';

// The school day, as the RFID readers and attendance functions count it.
const TODAY = `(now() at time zone 'Asia/Kolkata')::date`;

export function createAdminActions(deps) {
  const { config, log, push, run, one, rows, settings, audit, need, needPrimary, needStepUp, saveStudentAccount, generateCode, hashCode, input } = deps;
  const { text, longText, email, phone, id, uuid, date, list, audience, cardUid, validPassword, STUDENT_CODE } = input;
  const permissions = ['students', 'teachers', 'parents', 'attendance', 'content', 'notifications', 'reports', 'settings', 'security'];
  const json = value => JSON.parse(value);
  const agg = async (query, sql, params = []) =>
    json((await query(`select coalesce(json_agg(row_to_json(q)), '[]'::json)::text as body from (${sql}) q`, params)).rows[0].body);

  // ================================================================ dashboard
  async function dashboard(ctx) {
    return run(async query => {
      const counts = await one(query, `
        select (select count(*) from public.students)::int as students,
               (select count(*) from nexora_admin.teachers where active)::int as teachers,
               (select count(*) from nexora_admin.teachers where not active)::int as teachers_inactive,
               (select count(*) from nexora_admin.parents where active)::int as parents,
               (select count(distinct class_name) from public.students)::int as classes,
               (select count(*) from public.announcements where published and publish_at <= now() and (expires_at is null or expires_at > now()))::int as live_announcements`);
      const today = await one(query, `
        select ${TODAY}::text as date,
               count(*) filter (where r.status = 'Present')::int as present,
               count(*) filter (where r.status = 'Present' and r.is_late)::int as late,
               count(*) filter (where r.status = 'Absent')::int as absent,
               count(*) filter (where r.status = 'Leave')::int as leave,
               count(*) filter (where r.source = 'rfid')::int as rfid
        from public.attendance_records r where r.attendance_date = ${TODAY}`);
      today.unmarked = Math.max(0, counts.students - today.present - today.absent - today.leave);
      const week = await agg(query, `
        select d::date::text as date,
               count(r.id) filter (where r.status = 'Present')::int as present,
               count(r.id) filter (where r.status <> 'Present')::int as absent
        from generate_series(${TODAY} - 6, ${TODAY}, interval '1 day') d
        left join public.attendance_records r on r.attendance_date = d::date
        group by d order by d`);
      const activity = await agg(query, `
        select actor_name, action, summary, created_at from nexora_admin.audit_log order by created_at desc limit 8`);
      const scans = await agg(query, `
        select e.scanned_at, e.result, e.device_id, s.student_name, s.class_name
        from public.rfid_scan_events e left join public.students s on s.id = e.student_id
        order by e.scanned_at desc limit 6`);
      const announcements = await agg(query, `
        select id, title, audience, published, publish_at, pinned from public.announcements order by created_at desc limit 5`);

      // Things that need attention.
      const alerts = [];
      const offline = await rows(query, `select device_id from public.rfid_devices where last_seen_at < now() - interval '10 minutes' order by device_id`);
      if (offline.length) alerts.push({ tone: 'bad', text: `${offline.length} RFID reader${offline.length > 1 ? 's are' : ' is'} offline: ${offline.map(r => r.device_id).join(', ')}`, view: 'attendance' });
      const unknown = await one(query, `select count(distinct card_uid)::int as n from public.rfid_scan_events where result = 'unregistered_card' and attendance_date = ${TODAY}`);
      if (unknown.n) alerts.push({ tone: 'warn', text: `${unknown.n} unregistered card${unknown.n > 1 ? 's were' : ' was'} tapped today.`, view: 'attendance' });
      const failures = await one(query, `select count(*)::int as n from nexora_admin.security_events where kind like 'failed%' and created_at > now() - interval '24 hours'`);
      if (failures.n >= 5) alerts.push({ tone: 'bad', text: `${failures.n} failed Admin Hub sign-in attempts in the last 24 hours.`, view: 'security' });
      const locked = await one(query, `select count(*)::int as n from nexora_admin.accounts where locked_until > now()`);
      if (locked.n) alerts.push({ tone: 'bad', text: `${locked.n} administrator account${locked.n > 1 ? 's are' : ' is'} locked.`, view: 'admins' });
      const noLogin = await one(query, `select count(*)::int as n from public.students where auth_user_id is null`);
      if (noLogin.n) alerts.push({ tone: 'warn', text: `${noLogin.n} student${noLogin.n > 1 ? 's have' : ' has'} no portal password yet.`, view: 'students' });
      const noCard = await one(query, `select count(*)::int as n from public.students s where not exists (select 1 from public.student_rfid_cards c where c.student_id = s.id and c.active)`);
      if (noCard.n) alerts.push({ tone: 'muted', text: `${noCard.n} student${noCard.n > 1 ? 's have' : ' has'} no active RFID card.`, view: 'attendance' });
      if (config.teacherLoginCode && config.teacherAccessCode) alerts.push({ tone: 'muted', text: 'The shared teacher sign-in codes are still enabled on the server.', view: 'teachers' });
      if (!push?.configured) alerts.push({ tone: 'muted', text: 'Push notifications are not configured on the server.', view: 'notifications' });
      const school = await settings(query, 'school');
      if (!school.name) alerts.push({ tone: 'warn', text: 'Add the school name under Settings.', view: 'settings' });

      return { counts, today, week, activity, scans, announcements, alerts, shared_teacher_login: Boolean(config.teacherLoginCode && config.teacherAccessCode) };
    });
  }

  // ================================================================ students
  const STUDENT_FIELDS = 's.id, s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, s.guardian_email, s.created_at, (s.auth_user_id is not null) as has_login';

  async function studentsList(ctx, body) {
    need(ctx, 'students');
    const search = text(body.search, 80);
    const className = text(body.class_name, 60);
    return run(async query => {
      const params = [];
      const where = [];
      if (search) { params.push(`%${search}%`); where.push(`(s.student_name ilike $${params.length} or s.student_code ilike $${params.length} or coalesce(s.guardian_name, '') ilike $${params.length})`); }
      if (className) { params.push(className); where.push(`s.class_name = $${params.length}`); }
      const students = await agg(query, `
        select ${STUDENT_FIELDS},
               (select c.card_uid from public.student_rfid_cards c where c.student_id = s.id and c.active order by c.created_at desc limit 1) as card_uid,
               (select count(*) from nexora_admin.parent_children pc where pc.student_id = s.id)::int as parents
        from public.students s ${where.length ? 'where ' + where.join(' and ') : ''}
        order by s.class_name, s.student_name limit 5000`, params);
      const classes = await agg(query, `
        select coalesce(c.name, s.class_name) as name, c.grade, c.division, count(s.id)::int as students
        from nexora_admin.classes c full join public.students s on s.class_name = c.name
        group by 1, 2, 3 order by 1`);
      return { students, classes };
    });
  }

  async function studentGet(ctx, body) {
    need(ctx, 'students');
    const studentId = id(body.id, 'Student');
    return run(async query => {
      const student = await one(query, `select ${STUDENT_FIELDS}, s.study_hours, s.attendance_pct from public.students s where s.id = $1`, [studentId]);
      if (!student) throw new ApiError(404, 'not_found', 'Student not found.');
      const cards = await agg(query, 'select id, card_uid, active, created_at from public.student_rfid_cards where student_id = $1 order by active desc, created_at desc', [studentId]);
      const parents = await agg(query, `
        select p.id, p.full_name, p.phone, p.email, pc.relationship, p.active
        from nexora_admin.parent_children pc join nexora_admin.parents p on p.id = pc.parent_id where pc.student_id = $1 order by p.full_name`, [studentId]);
      const attendance = await agg(query, `
        select id, attendance_date, status, is_late, source, scanned_at, device_id
        from public.attendance_records where student_code = $1 order by attendance_date desc limit 120`, [student.student_code]);
      const summary = await one(query, `
        select count(*)::int as days, count(*) filter (where status = 'Present')::int as present,
               count(*) filter (where status = 'Present' and is_late)::int as late,
               count(*) filter (where status = 'Absent')::int as absent, count(*) filter (where status = 'Leave')::int as leave
        from public.attendance_records where student_code = $1`, [student.student_code]);
      return { student, cards, parents, attendance, summary };
    });
  }

  function studentInput(body) {
    return {
      student_name: text(body.student_name, 120, { required: true, label: 'Student name' }),
      class_name: text(body.class_name, 60, { required: true, label: 'Class' }),
      grade: text(body.grade, 20, { label: 'Grade' }),
      division: text(body.division, 20, { label: 'Division' }),
      guardian_name: text(body.guardian_name, 120, { label: 'Guardian name' }),
      guardian_phone: phone(body.guardian_phone, 'Guardian phone'),
      guardian_email: email(body.guardian_email, 'Guardian e-mail'),
    };
  }

  // Creates a student (with an optional password and card) or updates one.
  async function studentSave(ctx, body) {
    need(ctx, 'students');
    const fields = studentInput(body);
    const studentId = body.id ? id(body.id, 'Student') : null;
    const password = body.password ? String(body.password) : '';
    if (password && !validPassword(password)) throw new ApiError(400, 'invalid_input', 'Password must be between 10 and 72 characters.');
    const card = cardUid(body.card_uid);
    let wantedCode = text(body.student_code, 40, { label: 'Student ID' });
    wantedCode = wantedCode ? wantedCode.toUpperCase() : null;
    if (wantedCode && !STUDENT_CODE.test(wantedCode)) throw new ApiError(400, 'invalid_input', 'A student ID is 4 to 40 capital letters, digits or hyphens.');
    const passwordHash = password ? await hashPassword(password) : null;

    try {
      return await run(async query => {
        let student;
        if (studentId) {
          const before = await one(query, 'select * from public.students where id = $1 for update', [studentId]);
          if (!before) throw new ApiError(404, 'not_found', 'Student not found.');
          student = await one(query, `
            update public.students set student_name = $2, class_name = $3, grade = $4, division = $5,
                   guardian_name = $6, guardian_phone = $7, guardian_email = $8
            where id = $1 returning id, student_code, student_name, class_name, auth_user_id`,
            [studentId, fields.student_name, fields.class_name, fields.grade, fields.division, fields.guardian_name, fields.guardian_phone, fields.guardian_email]);
          const changed = Object.keys(fields).filter(key => (before[key] ?? null) !== (fields[key] ?? null));
          if (before.student_name !== fields.student_name && student.auth_user_id) {
            await query(`update auth.users set raw_user_meta_data = raw_user_meta_data || $2::text::jsonb where id = $1`,
              [student.auth_user_id, JSON.stringify({ display_name: fields.student_name })]);
          }
          await audit(query, ctx, 'student.update', 'student', studentId, `Updated ${fields.student_name} (${student.student_code})`,
            { changed: Object.fromEntries(changed.map(key => [key, { from: before[key] ?? null, to: fields[key] }])) });
        } else {
          const prefix = fields.class_name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20) || 'STU';
          for (let attempt = 0; attempt < 12 && !student; attempt++) {
            const code = wantedCode || `${prefix}-${1000 + Math.floor(Math.random() * 9000)}`;
            student = await one(query, `
              insert into public.students (student_code, student_name, class_name, grade, division, guardian_name, guardian_phone, guardian_email)
              values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (student_code) do nothing
              returning id, student_code, student_name, class_name, auth_user_id`,
              [code, fields.student_name, fields.class_name, fields.grade, fields.division, fields.guardian_name, fields.guardian_phone, fields.guardian_email]);
            if (!student && wantedCode) throw new ApiError(409, 'conflict', `Student ID ${wantedCode} is already in use.`);
          }
          if (!student) throw new Error('Could not generate a unique student ID.');
          await audit(query, ctx, 'student.create', 'student', student.id, `Added ${fields.student_name} (${student.student_code}) to ${fields.class_name}`);
        }
        if (passwordHash) {
          await saveStudentAccount(query, student, passwordHash);
          await audit(query, ctx, 'student.password', 'student', student.id, `Set the portal password of ${student.student_name}`);
        }
        if (card) await assignCard(query, ctx, student, card);
        return { ok: true, student: { id: Number(student.id), student_code: student.student_code, student_name: student.student_name, class_name: student.class_name } };
      });
    } catch (error) {
      if (error?.code === '23505') throw new ApiError(409, 'conflict', `Card ${card} was just assigned to another student.`);
      throw error;
    }
  }

  // Gives a student this card (their other active cards are switched off).
  // A card that belongs to someone else is refused, never silently moved.
  async function assignCard(query, ctx, student, uid) {
    const existing = await one(query, `
      select c.id, c.active, c.student_id, s.student_name from public.student_rfid_cards c
      left join public.students s on s.id = c.student_id where c.card_uid = $1 for update of c`, [uid]);
    if (existing?.active && Number(existing.student_id) !== Number(student.id)) {
      throw new ApiError(409, 'card_in_use', `Card ${uid} already belongs to ${existing.student_name || 'another student'}. Deactivate it first.`);
    }
    await query('update public.student_rfid_cards set active = false where student_id = $1 and card_uid <> $2 and active', [student.id, uid]);
    if (existing) await query('update public.student_rfid_cards set student_id = $1, active = true where id = $2', [student.id, existing.id]);
    else await query('insert into public.student_rfid_cards (student_id, card_uid) values ($1, $2)', [student.id, uid]);
    await audit(query, ctx, 'card.assign', 'student', student.id, `Card ${uid} assigned to ${student.student_name}`);
  }

  async function studentPassword(ctx, body) {
    need(ctx, 'students');
    if (!validPassword(body.password)) throw new ApiError(400, 'invalid_input', 'Password must be between 10 and 72 characters.');
    const passwordHash = await hashPassword(body.password);
    return run(async query => {
      const student = await one(query, 'select id, student_name, student_code, auth_user_id from public.students where id = $1', [id(body.id, 'Student')]);
      if (!student) throw new ApiError(404, 'not_found', 'Student not found.');
      await saveStudentAccount(query, student, passwordHash);
      await audit(query, ctx, 'student.password', 'student', student.id, `Set the portal password of ${student.student_name}`);
      return { ok: true };
    });
  }

  // Removes the student and everything recorded for them. Cannot be undone.
  async function studentDelete(ctx, body) {
    need(ctx, 'students');
    needStepUp(ctx);
    const studentId = id(body.id, 'Student');
    return run(async query => {
      const student = await one(query, 'select id, student_code, student_name, class_name, auth_user_id from public.students where id = $1 for update', [studentId]);
      if (!student) throw new ApiError(404, 'not_found', 'Student not found.');
      const removed = await one(query, `
        with a as (delete from public.attendance_records where student_code = $1 returning 1),
             u as (delete from public.student_updates where student_code = $1 returning 1),
             p as (delete from public.push_subscriptions where student_code = $1 returning 1),
             c as (delete from public.student_rfid_cards where student_id = $2 returning 1)
        select (select count(*) from a)::int as attendance, (select count(*) from u)::int as updates,
               (select count(*) from c)::int as cards`, [student.student_code, studentId]);
      await query('delete from public.students where id = $1', [studentId]);
      if (student.auth_user_id) {
        await query('delete from auth.nexora_sessions where user_id = $1', [student.auth_user_id]);
        await query('update auth.users set deleted_at = now(), encrypted_password = null where id = $1', [student.auth_user_id]);
      }
      await audit(query, ctx, 'student.delete', 'student', studentId, `Deleted ${student.student_name} (${student.student_code}, ${student.class_name})`, removed);
      return { ok: true, removed };
    });
  }

  // Bulk import: [{ student_name, class_name, grade?, division?, guardian_*?, student_code?, card_uid? }]
  async function studentsImport(ctx, body) {
    need(ctx, 'students');
    const input = Array.isArray(body.rows) ? body.rows : [];
    if (!input.length) throw new ApiError(400, 'invalid_input', 'The file has no student rows.');
    if (input.length > 2000) throw new ApiError(400, 'invalid_input', 'Import at most 2000 students at a time.');
    const results = [];
    for (const [index, row] of input.entries()) {
      try {
        const saved = await studentSave(ctx, { ...row, id: null, password: '' });
        results.push({ row: index + 1, ok: true, student_code: saved.student.student_code, student_name: saved.student.student_name });
      } catch (error) {
        results.push({ row: index + 1, ok: false, error: error instanceof ApiError ? error.message : 'Could not be saved.' });
      }
    }
    const created = results.filter(r => r.ok).length;
    await run(query => audit(query, ctx, 'student.import', 'student', null, `Imported ${created} of ${input.length} students`));
    return { created, failed: input.length - created, results };
  }

  // ================================================================ teachers
  // Teachers sign in at the existing teacher portal with their login code and
  // access code. Each has an auth.users row (role 'teacher').
  const teacherEmail = loginCode => `${loginCode.toLowerCase()}@teachers.nexora.local`;

  async function teachersList(ctx) {
    need(ctx, 'teachers');
    return run(async query => ({
      shared_login_enabled: Boolean(config.teacherLoginCode && config.teacherAccessCode),
      teachers: await agg(query, `
        select t.id, t.full_name, t.email, t.phone, t.login_code, t.subjects, t.classes, t.active, t.created_at,
               u.last_sign_in_at,
               (select count(*) from public.attendance_records r where r.marked_by = t.auth_user_id)::int as attendance_marked,
               (select count(*) from public.assignments a where a.created_by = t.auth_user_id)::int as assignments,
               (select count(*) from public.student_marks m where m.created_by = t.auth_user_id)::int as marks
        from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id
        order by t.active desc, t.full_name`),
    }));
  }

  function teacherInput(body) {
    return {
      full_name: text(body.full_name, 120, { required: true, label: 'Name' }),
      email: email(body.email),
      phone: phone(body.phone),
      subjects: list(body.subjects, 20, 60, 'subjects'),
      classes: list(body.classes, 40, 60, 'classes'),
    };
  }

  async function teacherSave(ctx, body) {
    need(ctx, 'teachers');
    const fields = teacherInput(body);
    if (fields.full_name.length < 2) throw new ApiError(400, 'invalid_input', 'Enter the teacher\'s full name.');
    const teacherId = body.id ? uuid(body.id, 'Teacher') : null;
    if (teacherId) {
      return run(async query => {
        const teacher = await one(query, `
          update nexora_admin.teachers set full_name = $2, email = $3, phone = $4, subjects = $5, classes = $6, updated_at = now()
          where id = $1 returning id, auth_user_id, login_code`, [teacherId, fields.full_name, fields.email, fields.phone, fields.subjects, fields.classes]);
        if (!teacher) throw new ApiError(404, 'not_found', 'Teacher not found.');
        if (teacher.auth_user_id) {
          await query(`update auth.users set raw_user_meta_data = raw_user_meta_data || $2::text::jsonb where id = $1`,
            [teacher.auth_user_id, JSON.stringify({ display_name: fields.full_name })]);
        }
        await audit(query, ctx, 'teacher.update', 'teacher', teacherId, `Updated teacher ${fields.full_name}`, { subjects: fields.subjects, classes: fields.classes });
        return { ok: true };
      });
    }
    // New teacher: generated codes, shown once.
    let loginCode = text(body.login_code, 40, { label: 'Login code' });
    loginCode = loginCode ? loginCode.toUpperCase() : generateCode('TCH', 2, 4);
    if (!/^[A-Z0-9-]{6,40}$/.test(loginCode)) throw new ApiError(400, 'invalid_input', 'A login code is 6 to 40 capital letters, digits or hyphens.');
    if (config.teacherLoginCode && loginCode === String(config.teacherLoginCode).trim().toUpperCase()) {
      throw new ApiError(409, 'conflict', 'That login code is reserved. Choose another.');
    }
    const accessCode = generateCode('', 3, 4);
    const accessHash = await hashCode(accessCode);
    try {
      return await run(async query => {
        const user = await one(query, `
          insert into auth.users (email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
          values ($1, now(), '{"role":"teacher"}'::jsonb, $2::text::jsonb) returning id`,
          [teacherEmail(loginCode), JSON.stringify({ display_name: fields.full_name })]);
        const teacher = await one(query, `
          insert into nexora_admin.teachers (auth_user_id, full_name, email, phone, login_code, access_code_hash, subjects, classes)
          values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
          [user.id, fields.full_name, fields.email, fields.phone, loginCode, accessHash, fields.subjects, fields.classes]);
        await audit(query, ctx, 'teacher.create', 'teacher', teacher.id, `Added teacher ${fields.full_name} (${loginCode})`);
        return { ok: true, id: teacher.id, login_code: loginCode, access_code: accessCode };
      });
    } catch (error) {
      if (error?.code === '23505') throw new ApiError(409, 'conflict', `Login code ${loginCode} is already in use.`);
      throw error;
    }
  }

  async function teacherResetCode(ctx, body) {
    need(ctx, 'teachers');
    needStepUp(ctx);
    const teacherId = uuid(body.id, 'Teacher');
    const accessCode = generateCode('', 3, 4);
    const accessHash = await hashCode(accessCode);
    return run(async query => {
      const teacher = await one(query, `update nexora_admin.teachers set access_code_hash = $2, updated_at = now() where id = $1 returning full_name, login_code, auth_user_id`, [teacherId, accessHash]);
      if (!teacher) throw new ApiError(404, 'not_found', 'Teacher not found.');
      if (teacher.auth_user_id) await query('delete from auth.nexora_sessions where user_id = $1', [teacher.auth_user_id]);
      await audit(query, ctx, 'teacher.reset_code', 'teacher', teacherId, `New access code for ${teacher.full_name}; their sessions were ended`);
      return { ok: true, login_code: teacher.login_code, access_code: accessCode };
    });
  }

  async function teacherActive(ctx, body) {
    need(ctx, 'teachers');
    const teacherId = uuid(body.id, 'Teacher');
    const active = body.active === true;
    return run(async query => {
      const teacher = await one(query, 'update nexora_admin.teachers set active = $2, updated_at = now() where id = $1 returning full_name, auth_user_id', [teacherId, active]);
      if (!teacher) throw new ApiError(404, 'not_found', 'Teacher not found.');
      if (teacher.auth_user_id) {
        await query(`update auth.users set banned_until = ${active ? 'null' : "'infinity'"} where id = $1`, [teacher.auth_user_id]);
        if (!active) await query('delete from auth.nexora_sessions where user_id = $1', [teacher.auth_user_id]);
      }
      await audit(query, ctx, active ? 'teacher.activate' : 'teacher.deactivate', 'teacher', teacherId, `${active ? 'Activated' : 'Deactivated'} teacher ${teacher.full_name}`);
      return { ok: true };
    });
  }

  async function teacherDelete(ctx, body) {
    need(ctx, 'teachers');
    needStepUp(ctx);
    const teacherId = uuid(body.id, 'Teacher');
    return run(async query => {
      const teacher = await one(query, 'delete from nexora_admin.teachers where id = $1 returning full_name, login_code, auth_user_id', [teacherId]);
      if (!teacher) throw new ApiError(404, 'not_found', 'Teacher not found.');
      if (teacher.auth_user_id) {
        // Records they created keep pointing at the (now closed) account.
        await query('delete from auth.nexora_sessions where user_id = $1', [teacher.auth_user_id]);
        await query(`update auth.users set deleted_at = now(), banned_until = 'infinity' where id = $1`, [teacher.auth_user_id]);
      }
      await audit(query, ctx, 'teacher.delete', 'teacher', teacherId, `Removed teacher ${teacher.full_name} (${teacher.login_code})`);
      return { ok: true };
    });
  }

  // ================================================================ parents
  async function parentsList(ctx, body) {
    need(ctx, 'parents');
    const search = text(body.search, 80);
    return run(async query => ({
      parents: await agg(query, `
        select p.id, p.full_name, p.phone, p.email, p.address, p.notes, p.active, p.created_at,
               coalesce((select json_agg(json_build_object('student_id', s.id, 'student_name', s.student_name, 'student_code', s.student_code,
                                                          'class_name', s.class_name, 'relationship', pc.relationship) order by s.student_name)
                         from nexora_admin.parent_children pc join public.students s on s.id = pc.student_id where pc.parent_id = p.id), '[]'::json) as children,
               (select max(l.created_at) from nexora_admin.parent_access_log l
                 join nexora_admin.parent_children pc on pc.parent_id = p.id join public.students s on s.id = pc.student_id
                 where l.student_code = s.student_code and l.success) as last_portal_visit
        from nexora_admin.parents p
        where $1::text is null or p.full_name ilike '%' || $1 || '%' or coalesce(p.phone, '') ilike '%' || $1 || '%' or coalesce(p.email, '') ilike '%' || $1 || '%'
           or exists (select 1 from nexora_admin.parent_children pc join public.students s on s.id = pc.student_id
                      where pc.parent_id = p.id and (s.student_name ilike '%' || $1 || '%' or s.student_code ilike '%' || $1 || '%'))
        order by p.active desc, p.full_name limit 5000`, [search]),
    }));
  }

  async function parentSave(ctx, body) {
    need(ctx, 'parents');
    const fields = {
      full_name: text(body.full_name, 120, { required: true, label: 'Name' }),
      phone: phone(body.phone),
      email: email(body.email),
      address: text(body.address, 300, { label: 'Address' }),
      notes: longText(body.notes, 1000, 'Notes'),
      active: body.active !== false,
    };
    if (fields.full_name.length < 2) throw new ApiError(400, 'invalid_input', 'Enter the parent\'s full name.');
    const children = (Array.isArray(body.children) ? body.children : []).slice(0, 20).map(child => ({
      student_id: id(child.student_id, 'Child'),
      relationship: text(child.relationship, 40, { label: 'Relationship' }),
    }));
    const parentId = body.id ? id(body.id, 'Parent') : null;
    return run(async query => {
      let parent;
      if (parentId) {
        parent = await one(query, `update nexora_admin.parents set full_name = $2, phone = $3, email = $4, address = $5, notes = $6, active = $7, updated_at = now()
                                   where id = $1 returning id`, [parentId, fields.full_name, fields.phone, fields.email, fields.address, fields.notes, fields.active]);
        if (!parent) throw new ApiError(404, 'not_found', 'Parent not found.');
      } else {
        parent = await one(query, `insert into nexora_admin.parents (full_name, phone, email, address, notes, active) values ($1, $2, $3, $4, $5, $6) returning id`,
          [fields.full_name, fields.phone, fields.email, fields.address, fields.notes, fields.active]);
      }
      await query('delete from nexora_admin.parent_children where parent_id = $1', [parent.id]);
      for (const child of children) {
        const exists = await one(query, 'select 1 from public.students where id = $1', [child.student_id]);
        if (!exists) throw new ApiError(400, 'invalid_input', 'One of the linked children no longer exists.');
        await query('insert into nexora_admin.parent_children (parent_id, student_id, relationship) values ($1, $2, $3) on conflict do nothing', [parent.id, child.student_id, child.relationship]);
      }
      await audit(query, ctx, parentId ? 'parent.update' : 'parent.create', 'parent', parent.id,
        `${parentId ? 'Updated' : 'Added'} parent ${fields.full_name} (${children.length} linked child${children.length === 1 ? '' : 'ren'})`);
      return { ok: true, id: Number(parent.id) };
    });
  }

  async function parentDelete(ctx, body) {
    need(ctx, 'parents');
    needStepUp(ctx);
    const parentId = id(body.id, 'Parent');
    return run(async query => {
      const parent = await one(query, 'delete from nexora_admin.parents where id = $1 returning full_name', [parentId]);
      if (!parent) throw new ApiError(404, 'not_found', 'Parent not found.');
      await audit(query, ctx, 'parent.delete', 'parent', parentId, `Deleted parent record ${parent.full_name}`);
      return { ok: true };
    });
  }

  // When the parent portal was opened for this parent's children.
  async function parentActivity(ctx, body) {
    need(ctx, 'parents');
    const parentId = id(body.id, 'Parent');
    return run(async query => ({
      activity: await agg(query, `
        select l.created_at, l.success, s.student_name, s.student_code
        from nexora_admin.parent_access_log l
        join public.students s on s.student_code = l.student_code
        join nexora_admin.parent_children pc on pc.student_id = s.id and pc.parent_id = $1
        order by l.created_at desc limit 200`, [parentId]),
    }));
  }

  // ================================================================ attendance and RFID
  function range(body, days = 30) {
    const to = date(body.to, 'End date') || null;
    const from = date(body.from, 'Start date') || null;
    return { from, to, days };
  }

  async function attendanceOverview(ctx, body) {
    need(ctx, 'attendance');
    const { from, to } = range(body);
    const className = text(body.class_name, 60);
    return run(async query => {
      const params = [from, to, className];
      const window = `r.attendance_date between coalesce($1::date, ${TODAY} - 29) and coalesce($2::date, ${TODAY})`;
      const byDay = await agg(query, `
        select r.attendance_date::text as date,
               count(*) filter (where r.status = 'Present')::int as present,
               count(*) filter (where r.status = 'Present' and r.is_late)::int as late,
               count(*) filter (where r.status = 'Absent')::int as absent,
               count(*) filter (where r.status = 'Leave')::int as leave
        from public.attendance_records r join public.students s on s.student_code = r.student_code
        where ${window} and ($3::text is null or s.class_name = $3)
        group by r.attendance_date order by r.attendance_date`, params);
      const byClass = await agg(query, `
        select s.class_name,
               count(distinct s.id)::int as students,
               count(r.id) filter (where r.status = 'Present')::int as present,
               count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late,
               count(r.id) filter (where r.status = 'Absent')::int as absent,
               count(r.id) filter (where r.status = 'Leave')::int as leave
        from public.students s left join public.attendance_records r on r.student_code = s.student_code and ${window}
        where ($3::text is null or s.class_name = $3)
        group by s.class_name order by s.class_name`, params);
      const totals = byDay.reduce((sum, day) => ({ present: sum.present + day.present, late: sum.late + day.late, absent: sum.absent + day.absent, leave: sum.leave + day.leave }),
        { present: 0, late: 0, absent: 0, leave: 0 });
      return { by_day: byDay, by_class: byClass, totals };
    });
  }

  async function attendanceRecords(ctx, body) {
    need(ctx, 'attendance');
    const day = date(body.date, 'Date');
    const className = text(body.class_name, 60);
    const search = text(body.search, 80);
    return run(async query => {
      // Every student of the day (marked or not), so gaps can be filled in.
      const records = await agg(query, `
        select s.id as student_id, s.student_code, s.student_name, s.class_name,
               r.id, r.status, r.is_late, r.source, r.scanned_at, r.device_id, r.created_at
        from public.students s
        left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date = coalesce($1::date, ${TODAY})
        where ($2::text is null or s.class_name = $2)
          and ($3::text is null or s.student_name ilike '%' || $3 || '%' or s.student_code ilike '%' || $3 || '%')
        order by s.class_name, s.student_name limit 5000`, [day, className, search]);
      const resolved = await one(query, `select coalesce($1::date, ${TODAY})::text as date`, [day]);
      return { date: resolved.date, records };
    });
  }

  // Sets (or adds) one student's attendance for a day, with a reason that goes
  // into the audit trail together with the previous value.
  async function attendanceCorrect(ctx, body) {
    need(ctx, 'attendance');
    const day = date(body.date, 'Date', { required: true });
    const code = text(body.student_code, 40, { required: true, label: 'Student' }).toUpperCase();
    const status = ['Present', 'Absent', 'Leave'].includes(body.status) ? body.status : null;
    if (!status) throw new ApiError(400, 'invalid_input', 'Status must be Present, Absent or Leave.');
    const late = status === 'Present' && body.is_late === true;
    const reason = text(body.reason, 300, { required: true, label: 'Reason' });
    return run(async query => {
      const student = await one(query, 'select student_name from public.students where student_code = $1', [code]);
      if (!student) throw new ApiError(404, 'not_found', 'Student not found.');
      const before = await one(query, 'select status, is_late, source from public.attendance_records where student_code = $1 and attendance_date = $2 for update', [code, day]);
      await query(`
        insert into public.attendance_records (student_code, attendance_date, status, is_late, source, marked_by)
        values ($1, $2, $3, $4, 'manual', null)
        on conflict (student_code, attendance_date) do update set status = excluded.status, is_late = excluded.is_late`,
        [code, day, status, late]);
      await audit(query, ctx, 'attendance.correct', 'attendance', `${code}:${day}`,
        `${student.student_name} on ${day}: ${before ? `${before.status}${before.is_late ? ' (late)' : ''}` : 'not marked'} → ${status}${late ? ' (late)' : ''}`,
        { reason, before, after: { status, is_late: late } });
      return { ok: true };
    });
  }

  async function attendanceDelete(ctx, body) {
    need(ctx, 'attendance');
    needStepUp(ctx);
    const recordId = id(body.id, 'Record');
    const reason = text(body.reason, 300, { required: true, label: 'Reason' });
    return run(async query => {
      const record = await one(query, 'delete from public.attendance_records where id = $1 returning student_code, attendance_date::text as date, status, is_late, source', [recordId]);
      if (!record) throw new ApiError(404, 'not_found', 'Record not found.');
      await audit(query, ctx, 'attendance.delete', 'attendance', `${record.student_code}:${record.date}`, `Deleted the ${record.date} record of ${record.student_code}`, { reason, before: record });
      return { ok: true };
    });
  }

  async function rfidOverview(ctx) {
    need(ctx, 'attendance');
    return run(async query => ({
      devices: await agg(query, `select device_id, firmware_version, wifi_rssi, queued_scans, last_seen_at, last_scan_at,
                                        last_seen_at > now() - interval '10 minutes' as online
                                 from public.rfid_devices order by device_id`),
      scans: await agg(query, `
        select e.id, e.card_uid, e.device_id, e.result, e.scanned_at, e.is_late, s.student_name, s.class_name
        from public.rfid_scan_events e left join public.students s on s.id = e.student_id
        where e.attendance_date = ${TODAY} order by e.scanned_at desc limit 300`),
      unknown: await agg(query, `
        select e.card_uid, count(*)::int as taps, max(e.scanned_at) as last_tap
        from public.rfid_scan_events e
        where e.result = 'unregistered_card' and e.scanned_at > now() - interval '14 days'
          and not exists (select 1 from public.student_rfid_cards c where c.card_uid = e.card_uid and c.active)
        group by e.card_uid order by max(e.scanned_at) desc limit 50`),
      cards: await agg(query, `
        select c.id, c.card_uid, c.active, c.created_at, s.id as student_id, s.student_name, s.student_code, s.class_name
        from public.student_rfid_cards c join public.students s on s.id = c.student_id
        order by c.active desc, s.class_name, s.student_name limit 5000`),
      // Card UIDs are unique, so a "duplicate" is a student with several live cards.
      duplicates: await agg(query, `
        select s.id as student_id, s.student_name, s.class_name, array_agg(c.card_uid order by c.created_at) as cards
        from public.student_rfid_cards c join public.students s on s.id = c.student_id
        where c.active group by s.id having count(*) > 1`),
    }));
  }

  async function cardAssign(ctx, body) {
    need(ctx, 'attendance');
    const uid = cardUid(body.card_uid);
    if (!uid) throw new ApiError(400, 'invalid_input', 'Enter the card UID.');
    try {
      return await run(async query => {
        const student = await one(query, 'select id, student_name from public.students where id = $1', [id(body.student_id, 'Student')]);
        if (!student) throw new ApiError(404, 'not_found', 'Student not found.');
        await assignCard(query, ctx, student, uid);
        return { ok: true };
      });
    } catch (error) {
      if (error?.code === '23505') throw new ApiError(409, 'card_in_use', `Card ${uid} was just assigned to another student.`);
      throw error;
    }
  }

  async function cardActive(ctx, body) {
    need(ctx, 'attendance');
    const active = body.active === true;
    return run(async query => {
      const card = await one(query, `select c.id, c.card_uid, c.student_id, s.student_name from public.student_rfid_cards c
                                     join public.students s on s.id = c.student_id where c.id = $1 for update of c`, [id(body.id, 'Card')]);
      if (!card) throw new ApiError(404, 'not_found', 'Card not found.');
      if (active) await query('update public.student_rfid_cards set active = false where student_id = $1 and id <> $2 and active', [card.student_id, card.id]);
      await query('update public.student_rfid_cards set active = $2 where id = $1', [card.id, active]);
      await audit(query, ctx, active ? 'card.activate' : 'card.deactivate', 'card', card.id, `Card ${card.card_uid} of ${card.student_name} ${active ? 'activated' : 'deactivated'}`);
      return { ok: true };
    });
  }

  // ================================================================ content
  async function announcementsList(ctx) {
    need(ctx, 'content');
    return run(async query => ({
      announcements: await agg(query, 'select * from public.announcements order by pinned desc, created_at desc limit 500'),
    }));
  }

  function publishWindow(body) {
    const at = body.publish_at ? new Date(body.publish_at) : null;
    const until = body.expires_at ? new Date(body.expires_at) : null;
    if ((at && Number.isNaN(at.getTime())) || (until && Number.isNaN(until.getTime()))) throw new ApiError(400, 'invalid_input', 'Dates must be valid.');
    if (at && until && until <= at) throw new ApiError(400, 'invalid_input', 'The end must be after the start.');
    return { publishAt: at ? at.toISOString() : null, expiresAt: until ? until.toISOString() : null };
  }

  async function announcementSave(ctx, body) {
    need(ctx, 'content');
    const title = text(body.title, 160, { required: true, label: 'Title' });
    const message = longText(body.body, 5000, 'Message');
    if (!message) throw new ApiError(400, 'invalid_input', 'Write the announcement.');
    const who = audience(body.audience);
    const className = text(body.class_name, 60, { label: 'Class' });
    const { publishAt, expiresAt } = publishWindow(body);
    const values = [title, message, who, className, body.pinned === true, body.published === true, publishAt, expiresAt];
    return run(async query => {
      let row;
      if (body.id) {
        row = await one(query, `update public.announcements set title = $2, body = $3, audience = $4, class_name = $5, pinned = $6, published = $7,
                                  publish_at = coalesce($8::timestamptz, publish_at), expires_at = $9, updated_at = now() where id = $1 returning id`,
          [id(body.id, 'Announcement'), ...values]);
        if (!row) throw new ApiError(404, 'not_found', 'Announcement not found.');
      } else {
        row = await one(query, `insert into public.announcements (title, body, audience, class_name, pinned, published, publish_at, expires_at)
                                values ($1, $2, $3, $4, $5, $6, coalesce($7::timestamptz, now()), $8) returning id`, values);
      }
      await audit(query, ctx, body.id ? 'announcement.update' : 'announcement.create', 'announcement', row.id,
        `${body.published === true ? 'Published' : 'Saved draft'}: ${title}`, { audience: who, class_name: className });
      return { ok: true, id: Number(row.id) };
    });
  }

  async function announcementDelete(ctx, body) {
    need(ctx, 'content');
    return run(async query => {
      const row = await one(query, 'delete from public.announcements where id = $1 returning title', [id(body.id, 'Announcement')]);
      if (!row) throw new ApiError(404, 'not_found', 'Announcement not found.');
      await audit(query, ctx, 'announcement.delete', 'announcement', body.id, `Deleted announcement: ${row.title}`);
      return { ok: true };
    });
  }

  async function resourcesList(ctx) {
    need(ctx, 'content');
    return run(async query => ({
      resources: await agg(query, `select id, title, description, kind, body, url, file_name, mime_type, size_bytes, folder, audience, class_name, published, created_at, updated_at
                                   from public.school_resources order by folder nulls first, title limit 2000`),
    }));
  }

  const ALLOWED_TYPES = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|text\/csv|application\/(msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|vnd\.ms-excel|vnd\.ms-powerpoint|zip))$/;

  async function resourceSave(ctx, body) {
    need(ctx, 'content');
    const kind = ['note', 'link', 'file'].includes(body.kind) ? body.kind : null;
    if (!kind) throw new ApiError(400, 'invalid_input', 'Choose a note, a link or a file.');
    const fields = {
      title: text(body.title, 160, { required: true, label: 'Title' }),
      description: longText(body.description, 2000, 'Description'),
      folder: text(body.folder, 60, { label: 'Folder' }),
      audience: audience(body.audience),
      class_name: text(body.class_name, 60, { label: 'Class' }),
      published: body.published === true,
      body: kind === 'note' ? longText(body.body, 20000, 'Note') : null,
      url: kind === 'link' ? text(body.url, 1000, { required: true, label: 'Link' }) : null,
    };
    if (kind === 'note' && !fields.body) throw new ApiError(400, 'invalid_input', 'Write the note.');
    if (kind === 'link' && !/^https:\/\/[^\s]+$/.test(fields.url)) throw new ApiError(400, 'invalid_input', 'Links must start with https://');
    let file = null;
    if (kind === 'file' && body.file_data) {
      const fileName = text(body.file_name, 200, { required: true, label: 'File name' }).replace(/[\\/:*?"<>|]/g, '_');
      const mime = text(body.mime_type, 120, { required: true, label: 'File type' }).toLowerCase();
      if (!ALLOWED_TYPES.test(mime)) throw new ApiError(400, 'invalid_input', 'Upload a PDF, image, text, CSV, Word, Excel, PowerPoint or ZIP file.');
      if (typeof body.file_data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(body.file_data)) throw new ApiError(400, 'invalid_input', 'The file could not be read.');
      const data = Buffer.from(body.file_data, 'base64');
      if (!data.length || data.length > 5 * 1024 * 1024) throw new ApiError(413, 'file_too_large', 'Files must be 5 MB or smaller.');
      file = { fileName, mime, data };
    }
    return run(async query => {
      let row;
      const resourceId = body.id ? id(body.id, 'Resource') : null;
      if (resourceId) {
        row = await one(query, `update public.school_resources set title = $2, description = $3, folder = $4, audience = $5, class_name = $6, published = $7,
                                  body = $8, url = $9, updated_at = now() where id = $1 and kind = $10 returning id`,
          [resourceId, fields.title, fields.description, fields.folder, fields.audience, fields.class_name, fields.published, fields.body, fields.url, kind]);
        if (!row) throw new ApiError(404, 'not_found', 'Resource not found.');
      } else {
        if (kind === 'file' && !file) throw new ApiError(400, 'invalid_input', 'Choose a file to upload.');
        row = await one(query, `insert into public.school_resources (title, description, folder, audience, class_name, published, body, url, kind)
                                values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
          [fields.title, fields.description, fields.folder, fields.audience, fields.class_name, fields.published, fields.body, fields.url, kind]);
      }
      if (file) {
        await query('update public.school_resources set file_name = $2, mime_type = $3, size_bytes = $4 where id = $1', [row.id, file.fileName, file.mime, file.data.length]);
        await query(`insert into nexora_admin.resource_files (resource_id, data) values ($1, $2)
                     on conflict (resource_id) do update set data = excluded.data`, [row.id, file.data]);
      }
      await audit(query, ctx, resourceId ? 'resource.update' : 'resource.create', 'resource', row.id,
        `${fields.published ? 'Published' : 'Saved'} ${kind}: ${fields.title}`, file ? { file: file.fileName, bytes: file.data.length } : null);
      return { ok: true, id: Number(row.id) };
    });
  }

  async function resourceDelete(ctx, body) {
    need(ctx, 'content');
    return run(async query => {
      const row = await one(query, 'delete from public.school_resources where id = $1 returning title', [id(body.id, 'Resource')]);
      if (!row) throw new ApiError(404, 'not_found', 'Resource not found.');
      await audit(query, ctx, 'resource.delete', 'resource', body.id, `Deleted resource: ${row.title}`);
      return { ok: true };
    });
  }

  async function resourceDownload(ctx, body) {
    need(ctx, 'content');
    return run(async query => {
      const file = await one(query, `select r.file_name, r.mime_type, encode(f.data, 'base64') as data from public.school_resources r
                                     join nexora_admin.resource_files f on f.resource_id = r.id where r.id = $1`, [id(body.id, 'Resource')]);
      if (!file) throw new ApiError(404, 'not_found', 'File not found.');
      return file;
    });
  }

  // ================================================================ notifications
  async function notifySend(ctx, body) {
    need(ctx, 'notifications');
    const title = text(body.title, 80, { required: true, label: 'Title' });
    const message = text(body.message, 300, { required: true, label: 'Message' });
    const who = ['all', 'students', 'teachers', 'parents'].includes(body.audience) ? body.audience : null;
    if (!who) throw new ApiError(400, 'invalid_input', 'Choose who receives the notification.');
    let target = text(body.target, 160, { label: 'Target' }) || 'ALL';
    if (who === 'teachers') target = 'ALL';
    if (!push?.configured) {
      await run(query => query(`insert into nexora_admin.notifications (title, message, audience, target, status, created_by) values ($1, $2, $3, $4, 'not_configured', $5)`,
        [title, message, who, target, ctx.account.id]));
      throw new ApiError(503, 'not_configured', 'Push notifications are not configured on the server (VAPID keys). The message was not sent.');
    }
    const roles = who === 'students' ? ['student'] : who === 'parents' ? ['parent'] : who === 'teachers' ? ['teacher'] : ['student', 'parent', 'teacher'];
    const subscriptions = await run(async query => {
      const studentRoles = roles.filter(role => role !== 'teacher');
      const found = studentRoles.length ? await push.findSubscriptions(query, studentRoles, await push.codesForTarget(query, target)) : [];
      if (roles.includes('teacher') && target === 'ALL') {
        found.push(...await rows(query, `select id, endpoint, p256dh, auth, role, student_code from public.push_subscriptions where role = 'teacher'`));
      }
      return found;
    });
    const tag = 'admin-' + Date.now();
    const sent = await push.deliver(subscriptions, role => ({
      title: '📢 ' + title, body: message, tag,
      url: role === 'parent' ? 'parent.html' : role === 'teacher' ? 'teacher.html' : 'index.html',
    }));
    const devices = new Set(subscriptions.map(row => row.endpoint + '|' + row.role)).size;
    const status = !devices ? 'no_devices' : sent >= devices ? 'delivered' : sent ? 'partial' : 'failed';
    await run(async query => {
      await query(`insert into nexora_admin.notifications (title, message, audience, target, devices, sent, status, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [title, message, who, target, devices, sent, status, ctx.account.id]);
      await audit(query, ctx, 'notification.send', 'notification', null, `Sent "${title}" to ${who}${target !== 'ALL' ? ` (${target})` : ''}: ${sent}/${devices} devices`);
    });
    return { ok: true, devices, sent, status };
  }

  async function notifyHistory(ctx) {
    need(ctx, 'notifications');
    return run(async query => ({
      configured: Boolean(push?.configured),
      devices: await agg(query, `select role, count(*)::int as devices from public.push_subscriptions group by role order by role`),
      history: await agg(query, `select n.id, n.title, n.message, n.audience, n.target, n.devices, n.sent, n.status, n.created_at, a.display_name as sent_by
                                 from nexora_admin.notifications n left join nexora_admin.accounts a on a.id = n.created_by
                                 order by n.created_at desc limit 200`),
    }));
  }

  // ================================================================ reports
  async function report(ctx, body) {
    const kind = String(body.kind || '');
    if (kind === 'activity') need(ctx, 'security'); else need(ctx, 'reports');
    const { from, to } = range(body);
    const span = `between coalesce($1::date, ${TODAY} - 29) and coalesce($2::date, ${TODAY})`;
    return run(async query => {
      switch (kind) {
        case 'students':
          return { rows: await agg(query, `
            select s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone,
                   (s.auth_user_id is not null) as has_login,
                   (select c.card_uid from public.student_rfid_cards c where c.student_id = s.id and c.active limit 1) as card_uid,
                   (select count(*) from public.attendance_records r where r.student_code = s.student_code and r.attendance_date ${span} and r.status = 'Present')::int as present_days,
                   (select count(*) from public.attendance_records r where r.student_code = s.student_code and r.attendance_date ${span})::int as recorded_days
            from public.students s order by s.class_name, s.student_name`, [from, to]) };
        case 'teachers':
          return { rows: await agg(query, `
            select t.full_name, t.login_code, t.email, t.phone, array_to_string(t.subjects, ', ') as subjects, array_to_string(t.classes, ', ') as classes,
                   t.active, u.last_sign_in_at,
                   (select count(*) from public.attendance_records r where r.marked_by = t.auth_user_id and r.attendance_date ${span})::int as attendance_marked,
                   (select count(*) from public.assignments a where a.created_by = t.auth_user_id)::int as assignments
            from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id order by t.full_name`, [from, to]) };
        case 'parents':
          return { rows: await agg(query, `
            select p.full_name, p.phone, p.email, p.active,
                   string_agg(s.student_name || ' (' || s.class_name || ')', '; ' order by s.student_name) as children,
                   (select count(*) from nexora_admin.parent_access_log l join nexora_admin.parent_children pc2 on pc2.parent_id = p.id
                     join public.students s2 on s2.id = pc2.student_id where l.student_code = s2.student_code and l.success
                     and l.created_at::date ${span})::int as portal_visits
            from nexora_admin.parents p left join nexora_admin.parent_children pc on pc.parent_id = p.id
            left join public.students s on s.id = pc.student_id group by p.id order by p.full_name`, [from, to]) };
        case 'attendance':
          return { rows: await agg(query, `
            select r.attendance_date::text as date, s.class_name, s.student_code, s.student_name, r.status, r.is_late, r.source, r.scanned_at
            from public.attendance_records r join public.students s on s.student_code = r.student_code
            where r.attendance_date ${span} order by r.attendance_date desc, s.class_name, s.student_name limit 20000`, [from, to]) };
        case 'class_attendance':
          return { rows: await agg(query, `
            select s.class_name, count(distinct s.id)::int as students,
                   count(r.id) filter (where r.status = 'Present')::int as present,
                   count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late,
                   count(r.id) filter (where r.status = 'Absent')::int as absent,
                   count(r.id) filter (where r.status = 'Leave')::int as leave,
                   round(100.0 * count(r.id) filter (where r.status = 'Present') / nullif(count(r.id), 0), 1) as attendance_rate
            from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date ${span}
            group by s.class_name order by s.class_name`, [from, to]) };
        case 'monthly':
          return { rows: await agg(query, `
            select to_char(date_trunc('month', r.attendance_date), 'YYYY-MM') as month, s.class_name,
                   count(distinct r.attendance_date)::int as school_days,
                   count(*) filter (where r.status = 'Present')::int as present,
                   count(*) filter (where r.status = 'Present' and r.is_late)::int as late,
                   count(*) filter (where r.status <> 'Present')::int as absent_or_leave,
                   round(100.0 * count(*) filter (where r.status = 'Present') / nullif(count(*), 0), 1) as attendance_rate
            from public.attendance_records r join public.students s on s.student_code = r.student_code
            where r.attendance_date > ${TODAY} - interval '12 months'
            group by 1, 2 order by 1 desc, 2`) };
        case 'activity':
          return { rows: await agg(query, `
            select created_at, actor_name, action, summary, target_type, target_id, ip from nexora_admin.audit_log
            where created_at::date ${span} order by created_at desc limit 5000`, [from, to]) };
        default:
          throw new ApiError(400, 'invalid_input', 'Unknown report.');
      }
    });
  }

  // ================================================================ administrators and security
  function permissionList(value) {
    const items = list(value, permissions.length, 20, 'permissions');
    if (items.some(item => !permissions.includes(item))) throw new ApiError(400, 'invalid_input', 'Unknown permission.');
    return items;
  }

  async function adminsList(ctx) {
    need(ctx, 'security');
    return run(async query => ({
      permissions,
      admins: await agg(query, `
        select a.id, a.display_name, a.is_primary, a.permissions, a.active, a.locked_until > now() as locked, a.locked_until,
               a.created_at, a.last_login_at, c.display_name as created_by,
               (select count(*) from nexora_admin.sessions s where s.account_id = a.id and s.expires_at > now())::int as sessions
        from nexora_admin.accounts a left join nexora_admin.accounts c on c.id = a.created_by
        order by a.is_primary desc, a.display_name`),
    }));
  }

  async function adminSave(ctx, body) {
    needPrimary(ctx);
    needStepUp(ctx);
    const name = text(body.display_name, 80, { required: true, label: 'Name' });
    if (name.length < 2) throw new ApiError(400, 'invalid_input', 'Enter the administrator\'s name.');
    const granted = permissionList(body.permissions);
    if (body.id) {
      const adminId = uuid(body.id, 'Administrator');
      return run(async query => {
        const row = await one(query, `update nexora_admin.accounts set display_name = $2, permissions = $3, updated_at = now()
                                      where id = $1 and not is_primary returning id`, [adminId, name, granted]);
        if (!row) throw new ApiError(404, 'not_found', 'Administrator not found (the primary administrator cannot be changed here).');
        await audit(query, ctx, 'admin.update', 'admin', adminId, `Updated administrator ${name}`, { permissions: granted });
        return { ok: true };
      });
    }
    const loginCode = generateCode('ADM', 2, 4);
    const secretCode = generateCode('', 4, 4);
    const [loginHash, secretHash] = await Promise.all([hashCode(loginCode), hashCode(secretCode)]);
    return run(async query => {
      const row = await one(query, `insert into nexora_admin.accounts (display_name, login_code_hash, secret_code_hash, permissions, created_by)
                                    values ($1, $2, $3, $4, $5) returning id`, [name, loginHash, secretHash, granted, ctx.account.id]);
      await audit(query, ctx, 'admin.create', 'admin', row.id, `Added administrator ${name}`, { permissions: granted });
      return { ok: true, id: row.id, login_code: loginCode, secret_code: secretCode };
    });
  }

  async function adminActive(ctx, body) {
    needPrimary(ctx);
    needStepUp(ctx);
    const adminId = uuid(body.id, 'Administrator');
    const active = body.active === true;
    return run(async query => {
      const row = await one(query, `update nexora_admin.accounts set active = $2, locked_until = case when $2 then null else locked_until end,
                                      failed_attempts = 0, updated_at = now() where id = $1 and not is_primary returning display_name`, [adminId, active]);
      if (!row) throw new ApiError(404, 'not_found', 'Administrator not found (the primary administrator cannot be deactivated).');
      if (!active) await query('delete from nexora_admin.sessions where account_id = $1', [adminId]);
      await audit(query, ctx, active ? 'admin.activate' : 'admin.deactivate', 'admin', adminId, `${active ? 'Activated' : 'Deactivated'} administrator ${row.display_name}`);
      return { ok: true };
    });
  }

  async function adminResetCodes(ctx, body) {
    needStepUp(ctx);
    const adminId = uuid(body.id, 'Administrator');
    // The primary administrator resets anyone's codes; others only their own.
    if (!ctx.account.is_primary && adminId !== ctx.account.id) throw new ApiError(403, 'forbidden', 'Only the primary administrator can reset another administrator\'s codes.');
    const loginCode = generateCode('ADM', 2, 4);
    const secretCode = generateCode('', 4, 4);
    const [loginHash, secretHash] = await Promise.all([hashCode(loginCode), hashCode(secretCode)]);
    return run(async query => {
      const row = await one(query, `update nexora_admin.accounts set login_code_hash = $2, secret_code_hash = $3, failed_attempts = 0, locked_until = null, updated_at = now()
                                    where id = $1 returning display_name`, [adminId, loginHash, secretHash]);
      if (!row) throw new ApiError(404, 'not_found', 'Administrator not found.');
      await query('delete from nexora_admin.sessions where account_id = $1', [adminId]);
      await audit(query, ctx, 'admin.reset_codes', 'admin', adminId, `New login and secret codes for ${row.display_name}; their sessions were ended`);
      return { ok: true, login_code: loginCode, secret_code: secretCode, signed_out: adminId === ctx.account.id };
    });
  }

  async function adminDelete(ctx, body) {
    needPrimary(ctx);
    needStepUp(ctx);
    const adminId = uuid(body.id, 'Administrator');
    return run(async query => {
      const row = await one(query, 'delete from nexora_admin.accounts where id = $1 and not is_primary returning display_name', [adminId]);
      if (!row) throw new ApiError(404, 'not_found', 'Administrator not found (the primary administrator cannot be removed).');
      await audit(query, ctx, 'admin.delete', 'admin', adminId, `Removed administrator ${row.display_name}`);
      return { ok: true };
    });
  }

  async function securityLog(ctx, body) {
    need(ctx, 'security');
    const kind = text(body.kind, 40);
    return run(async query => ({
      events: await agg(query, `
        select e.id, e.kind, e.ip, e.user_agent, e.detail, e.created_at, a.display_name
        from nexora_admin.security_events e left join nexora_admin.accounts a on a.id = e.account_id
        where $1::text is null or e.kind = $1 or ($1 = 'failed' and e.kind like 'failed%')
        order by e.created_at desc limit 500`, [kind]),
    }));
  }

  async function auditLog(ctx, body) {
    need(ctx, 'security');
    const search = text(body.search, 80);
    return run(async query => ({
      entries: await agg(query, `
        select id, actor_name, action, target_type, target_id, summary, details, ip, created_at from nexora_admin.audit_log
        where $1::text is null or summary ilike '%' || $1 || '%' or action ilike '%' || $1 || '%' or coalesce(actor_name, '') ilike '%' || $1 || '%'
        order by created_at desc limit 500`, [search]),
    }));
  }

  async function sessionsList(ctx) {
    need(ctx, 'security');
    return run(async query => ({
      current: ctx.sessionId,
      sessions: await agg(query, `
        select s.id, a.display_name, s.ip, s.user_agent, s.created_at, s.last_seen_at, s.expires_at
        from nexora_admin.sessions s join nexora_admin.accounts a on a.id = s.account_id
        where s.expires_at > now() order by s.last_seen_at desc`),
      portal_sessions: await one(query, `
        select count(*) filter (where u.raw_app_meta_data ->> 'role' = 'student')::int as students,
               count(*) filter (where u.raw_app_meta_data ->> 'role' in ('teacher', 'school_admin') or lower(u.email) = 'teacher@auraway.app')::int as teachers
        from auth.nexora_sessions n join auth.users u on u.id = n.user_id where n.expires_at > now()`),
    }));
  }

  async function sessionRevoke(ctx, body) {
    need(ctx, 'security');
    if (body.scope === 'teachers' || body.scope === 'students') {
      needStepUp(ctx);
      return run(async query => {
        const condition = body.scope === 'students'
          ? `u.raw_app_meta_data ->> 'role' = 'student'`
          : `(u.raw_app_meta_data ->> 'role' in ('teacher', 'school_admin') or lower(u.email) = 'teacher@auraway.app')`;
        const removed = await one(query, `with d as (delete from auth.nexora_sessions n using auth.users u where u.id = n.user_id and ${condition} returning 1)
                                          select count(*)::int as n from d`);
        await audit(query, ctx, 'sessions.revoke', 'sessions', body.scope, `Signed out all ${body.scope} (${removed.n} sessions)`);
        return { ok: true, removed: removed.n };
      });
    }
    const sessionId = uuid(body.id, 'Session');
    return run(async query => {
      const row = await one(query, `delete from nexora_admin.sessions s using nexora_admin.accounts a where s.id = $1 and a.id = s.account_id
                                    and ($2 or s.account_id = $3) returning a.display_name`, [sessionId, ctx.account.is_primary, ctx.account.id]);
      if (!row) throw new ApiError(404, 'not_found', 'Session not found, or it belongs to another administrator.');
      await audit(query, ctx, 'session.revoke', 'session', sessionId, `Ended an Admin Hub session of ${row.display_name}`);
      return { ok: true, signed_out: sessionId === ctx.sessionId };
    });
  }

  // ================================================================ settings, classes, backup
  const SETTINGS_KEYS = ['school', 'academic_year', 'portal', 'security'];

  async function settingsGet(ctx) {
    need(ctx, 'settings');
    return run(async query => {
      const values = Object.fromEntries((await rows(query, `select key, value from nexora_admin.settings where key = any($1)`, [SETTINGS_KEYS])).map(r => [r.key, r.value]));
      const attendance = await one(query, `select to_char(late_after, 'HH24:MI') as late_after, leaderboard_for_students from public.attendance_settings limit 1`);
      return { ...values, attendance: attendance || {} };
    });
  }

  function settingsValue(key, value) {
    const v = value && typeof value === 'object' ? value : {};
    const bool = x => x === true;
    const num = (x, min, max, label) => {
      const n = Number(x);
      if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, 'invalid_input', `${label} must be a whole number from ${min} to ${max}.`);
      return n;
    };
    switch (key) {
      case 'school': {
        const website = text(v.website, 200, { label: 'Website' });
        if (website && !/^https:\/\//.test(website)) throw new ApiError(400, 'invalid_input', 'The website must start with https://');
        return { name: text(v.name, 120, { label: 'School name' }) || '', address: text(v.address, 300, { label: 'Address' }) || '',
          phone: phone(v.phone, 'School phone') || '', email: email(v.email, 'School e-mail') || '', website: website || '' };
      }
      case 'academic_year': {
        const starts = date(v.starts_on, 'Start date');
        const ends = date(v.ends_on, 'End date');
        if (starts && ends && ends <= starts) throw new ApiError(400, 'invalid_input', 'The academic year must end after it starts.');
        return { name: text(v.name, 40, { label: 'Academic year' }) || '', starts_on: starts, ends_on: ends };
      }
      case 'portal':
        return { parent_code_access: bool(v.parent_code_access), parent_show_attendance: bool(v.parent_show_attendance), parent_show_homework: bool(v.parent_show_homework),
          parent_show_timetable: bool(v.parent_show_timetable), parent_show_teacher_notes: bool(v.parent_show_teacher_notes) };
      case 'security':
        return { session_idle_minutes: num(v.session_idle_minutes, 5, 240, 'Idle timeout'), session_max_hours: num(v.session_max_hours, 1, 24, 'Session length'),
          lockout_threshold: num(v.lockout_threshold, 3, 20, 'Lockout threshold'), lockout_minutes: num(v.lockout_minutes, 5, 1440, 'Lockout duration'),
          step_up_minutes: num(v.step_up_minutes, 1, 30, 'Confirmation window') };
      default:
        throw new ApiError(400, 'invalid_input', 'Unknown setting.');
    }
  }

  async function settingsSave(ctx, body) {
    need(ctx, 'settings');
    const key = String(body.key || '');
    if (key === 'security') needStepUp(ctx);
    if (key === 'attendance') {
      const lateAfter = typeof body.value?.late_after === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.value.late_after) ? body.value.late_after : null;
      if (!lateAfter) throw new ApiError(400, 'invalid_input', 'Late after must be a time like 08:15.');
      return run(async query => {
        await query('update public.attendance_settings set late_after = $1::time, leaderboard_for_students = $2', [lateAfter, body.value.leaderboard_for_students !== false]);
        await audit(query, ctx, 'settings.attendance', 'settings', 'attendance', `Late after ${lateAfter}`);
        return { ok: true };
      });
    }
    const value = settingsValue(key, body.value);
    return run(async query => {
      await query(`insert into nexora_admin.settings (key, value, updated_at, updated_by) values ($1, $2::text::jsonb, now(), $3)
                   on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [key, JSON.stringify(value), ctx.account.id]);
      await audit(query, ctx, 'settings.' + key, 'settings', key, `Changed ${key.replace('_', ' ')} settings`, value);
      return { ok: true, value };
    });
  }

  // The school code (level 1). Primary administrator only.
  async function schoolCodeChange(ctx, body) {
    needPrimary(ctx);
    needStepUp(ctx);
    const code = typeof body.school_code === 'string' ? body.school_code.trim().toUpperCase() : '';
    if (!/^[A-Z0-9-]{8,60}$/.test(code)) throw new ApiError(400, 'invalid_input', 'The school code must be 8 to 60 letters, digits or hyphens.');
    const hash = await hashCode(code);
    return run(async query => {
      await query(`update nexora_admin.settings set value = $1::text::jsonb, updated_at = now(), updated_by = $2 where key = 'school_code'`, [JSON.stringify({ hash }), ctx.account.id]);
      await audit(query, ctx, 'settings.school_code', 'settings', 'school_code', 'Changed the school access code');
      return { ok: true };
    });
  }

  async function classSave(ctx, body) {
    need(ctx, 'settings');
    const name = text(body.name, 60, { required: true, label: 'Class name' });
    const renameFrom = text(body.rename_from, 60);
    const grade = text(body.grade, 20, { label: 'Grade' });
    const division = text(body.division, 20, { label: 'Division' });
    const teacherId = body.class_teacher_id ? uuid(body.class_teacher_id, 'Class teacher') : null;
    if (renameFrom && renameFrom !== name) needStepUp(ctx);
    return run(async query => {
      if (renameFrom && renameFrom !== name) {
        const clash = await one(query, 'select 1 from public.students where class_name = $1 union select 1 from nexora_admin.classes where name = $1', [name]);
        if (clash) throw new ApiError(409, 'conflict', `Class ${name} already exists.`);
        const moved = await one(query, `with s as (update public.students set class_name = $2 where class_name = $1 returning 1) select count(*)::int as n from s`, [renameFrom, name]);
        await query(`update public.assignments set target_code = 'CLASS:' || $2 where target_code = 'CLASS:' || $1`, [renameFrom, name]);
        await query('update public.announcements set class_name = $2 where class_name = $1', [renameFrom, name]);
        await query('update public.school_resources set class_name = $2 where class_name = $1', [renameFrom, name]);
        await query('update nexora_admin.teachers set classes = array_replace(classes, $1, $2)', [renameFrom, name]);
        await query('delete from nexora_admin.classes where name = $1', [renameFrom]);
        await audit(query, ctx, 'class.rename', 'class', name, `Renamed class ${renameFrom} to ${name} (${moved.n} students moved)`);
      }
      await query(`insert into nexora_admin.classes (name, grade, division, class_teacher_id) values ($1, $2, $3, $4)
                   on conflict (name) do update set grade = excluded.grade, division = excluded.division, class_teacher_id = excluded.class_teacher_id`,
        [name, grade, division, teacherId]);
      await audit(query, ctx, 'class.save', 'class', name, `Saved class ${name}`, { grade, division });
      return { ok: true };
    });
  }

  async function classesList(ctx) {
    need(ctx, 'settings');
    return run(async query => ({
      classes: await agg(query, `
        select coalesce(c.name, s.class_name) as name, c.grade, c.division, c.class_teacher_id, t.full_name as class_teacher,
               count(s.id)::int as students, c.name is not null as managed
        from nexora_admin.classes c full join public.students s on s.class_name = c.name
        left join nexora_admin.teachers t on t.id = c.class_teacher_id
        group by 1, 2, 3, 4, 5, 7 order by 1`),
      teachers: await agg(query, 'select id, full_name from nexora_admin.teachers where active order by full_name'),
    }));
  }

  async function classDelete(ctx, body) {
    need(ctx, 'settings');
    const name = text(body.name, 60, { required: true, label: 'Class' });
    return run(async query => {
      const used = await one(query, 'select count(*)::int as n from public.students where class_name = $1', [name]);
      if (used.n) throw new ApiError(409, 'conflict', `${used.n} student${used.n > 1 ? 's are' : ' is'} still in ${name}. Move them first.`);
      await query('delete from nexora_admin.classes where name = $1', [name]);
      await audit(query, ctx, 'class.delete', 'class', name, `Removed class ${name}`);
      return { ok: true };
    });
  }

  // A JSON copy of the school's records (no passwords, code hashes or files).
  async function exportBackup(ctx) {
    need(ctx, 'settings');
    needStepUp(ctx);
    return run(async query => {
      const tables = {
        students: 'select id, student_code, student_name, class_name, grade, division, guardian_name, guardian_phone, guardian_email, study_hours, attendance_pct, created_at from public.students order by id',
        attendance_records: 'select student_code, attendance_date, status, is_late, source, scanned_at, device_id, created_at from public.attendance_records order by attendance_date, student_code',
        student_rfid_cards: 'select student_id, card_uid, active, created_at from public.student_rfid_cards order by id',
        assignments: 'select id, title, subject, due_date, target_code, created_at from public.assignments order by id',
        student_updates: 'select assignment_id, student_code, status, updated_at from public.student_updates order by id',
        student_marks: 'select student_id, exam_name, subject, marks_obtained, marks_total, assessed_on, teacher_note from public.student_marks',
        timetable: 'select day_of_week, period_type, title, start_time, end_time, room, note from public.pulse_timetable',
        announcements: 'select title, body, audience, class_name, pinned, published, publish_at, expires_at, created_at from public.announcements order by id',
        resources: 'select title, description, kind, body, url, file_name, folder, audience, class_name, published from public.school_resources order by id',
        teachers: 'select full_name, email, phone, login_code, subjects, classes, active, created_at from nexora_admin.teachers order by full_name',
        parents: 'select p.id, p.full_name, p.phone, p.email, p.address, p.notes, p.active, array_agg(pc.student_id) filter (where pc.student_id is not null) as student_ids from nexora_admin.parents p left join nexora_admin.parent_children pc on pc.parent_id = p.id group by p.id order by p.id',
        classes: 'select name, grade, division from nexora_admin.classes order by name',
      };
      const backup = { generated_at: new Date().toISOString(), format: 'nexora-backup-1' };
      for (const [name, sql] of Object.entries(tables)) backup[name] = await agg(query, sql);
      backup.settings = Object.fromEntries((await rows(query, `select key, value from nexora_admin.settings where key = any($1)`, [SETTINGS_KEYS])).map(r => [r.key, r.value]));
      await audit(query, ctx, 'backup.export', 'backup', null, 'Downloaded a data backup');
      return backup;
    });
  }

  // Class names for pickers; any signed-in administrator may read them.
  async function classNamesList() {
    return run(async query => ({
      classes: (await rows(query, `select name from nexora_admin.classes union select distinct class_name from public.students order by 1`)).map(r => r.name),
    }));
  }

  return {
    dashboard, 'class-names': classNamesList,
    'students-list': studentsList, 'student-get': studentGet, 'student-save': studentSave, 'student-password': studentPassword,
    'student-delete': studentDelete, 'students-import': studentsImport,
    'teachers-list': teachersList, 'teacher-save': teacherSave, 'teacher-reset-code': teacherResetCode, 'teacher-active': teacherActive, 'teacher-delete': teacherDelete,
    'parents-list': parentsList, 'parent-save': parentSave, 'parent-delete': parentDelete, 'parent-activity': parentActivity,
    'attendance-overview': attendanceOverview, 'attendance-records': attendanceRecords, 'attendance-correct': attendanceCorrect, 'attendance-delete': attendanceDelete,
    'rfid-overview': rfidOverview, 'card-assign': cardAssign, 'card-active': cardActive,
    'announcements-list': announcementsList, 'announcement-save': announcementSave, 'announcement-delete': announcementDelete,
    'resources-list': resourcesList, 'resource-save': resourceSave, 'resource-delete': resourceDelete, 'resource-download': resourceDownload,
    'notify-send': notifySend, 'notify-history': notifyHistory,
    report,
    'admins-list': adminsList, 'admin-save': adminSave, 'admin-active': adminActive, 'admin-reset-codes': adminResetCodes, 'admin-delete': adminDelete,
    'security-log': securityLog, 'audit-log': auditLog, 'sessions-list': sessionsList, 'session-revoke': sessionRevoke,
    'settings-get': settingsGet, 'settings-save': settingsSave, 'school-code-change': schoolCodeChange,
    'classes-list': classesList, 'class-save': classSave, 'class-delete': classDelete,
    'export-backup': exportBackup,
  };
}


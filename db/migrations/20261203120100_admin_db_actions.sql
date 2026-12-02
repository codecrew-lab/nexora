-- NEXORA Admin Hub actions and the entry point public.nexora_admin_api().
-- See 20261203120000_admin_db_backend.sql for the sign-in, sessions and roles.
-- Each action: nexora_admin.a_<name>(ctx, body) → jsonb. It checks its own
-- permission, validates its input and writes the audit log. Errors are raised
-- with nexora_admin.fail(); the entry point turns them into { error } objects
-- and rolls back that action's changes.

begin;

-- ===========================================================================
-- Dashboard and lookups
-- ===========================================================================
create or replace function nexora_admin.a_dashboard(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_today date := nexora_admin.school_today();
  v_counts jsonb;
  v_day jsonb;
  v_alerts jsonb := '[]';
  v_n integer;
  v_text text;
begin
  select jsonb_build_object(
    'students', (select count(*) from public.students),
    'teachers', (select count(*) from nexora_admin.teachers where active),
    'teachers_inactive', (select count(*) from nexora_admin.teachers where not active),
    'parents', (select count(*) from nexora_admin.parents where active),
    'classes', (select count(distinct class_name) from public.students),
    'live_announcements', (select count(*) from public.announcements where published and publish_at <= now() and (expires_at is null or expires_at > now())))
  into v_counts;
  select jsonb_build_object('date', v_today,
    'present', count(*) filter (where status = 'Present'), 'late', count(*) filter (where status = 'Present' and is_late),
    'absent', count(*) filter (where status = 'Absent'), 'leave', count(*) filter (where status = 'Leave'),
    'rfid', count(*) filter (where source = 'rfid'))
  into v_day from public.attendance_records where attendance_date = v_today;
  v_day := v_day || jsonb_build_object('unmarked', greatest(0, (v_counts ->> 'students')::int - (v_day ->> 'present')::int - (v_day ->> 'absent')::int - (v_day ->> 'leave')::int));

  select string_agg(device_id, ', ' order by device_id), count(*) into v_text, v_n from public.rfid_devices where last_seen_at < now() - interval '10 minutes';
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'bad', 'view', 'attendance', 'text', format('%s RFID reader%s offline: %s', v_n, case when v_n > 1 then 's are' else ' is' end, v_text)); end if;
  select count(distinct card_uid) into v_n from public.rfid_scan_events where result = 'unregistered_card' and attendance_date = v_today;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'attendance', 'text', format('%s unregistered card%s tapped today.', v_n, case when v_n > 1 then 's were' else ' was' end)); end if;
  select count(*) into v_n from nexora_admin.security_events where kind like 'failed%' and created_at > now() - interval '24 hours';
  if v_n >= 5 then v_alerts := v_alerts || jsonb_build_object('tone', 'bad', 'view', 'security', 'text', format('%s failed Admin Hub sign-in attempts in the last 24 hours.', v_n)); end if;
  select count(*) into v_n from nexora_admin.accounts where locked_until > now();
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'bad', 'view', 'admins', 'text', format('%s administrator account%s locked.', v_n, case when v_n > 1 then 's are' else ' is' end)); end if;
  select count(*) into v_n from public.students where auth_user_id is null;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'students', 'text', format('%s student%s no portal password yet.', v_n, case when v_n > 1 then 's have' else ' has' end)); end if;
  select count(*) into v_n from public.students s where not exists (select 1 from public.student_rfid_cards c where c.student_id = s.id and c.active);
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'attendance', 'text', format('%s student%s no active RFID card.', v_n, case when v_n > 1 then 's have' else ' has' end)); end if;
  select count(*) into v_n from nexora_admin.teachers where active and role_id is null;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'teachers', 'text', format('%s teacher%s no role yet, so full access.', v_n, case when v_n > 1 then 's have' else ' has' end)); end if;
  if coalesce((select value ->> 'name' from nexora_admin.settings where key = 'school'), '') = '' then
    v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'settings', 'text', 'Add the school name under Settings.');
  end if;

  return jsonb_build_object('counts', v_counts, 'today', v_day, 'alerts', v_alerts,
    'week', nexora_admin.rows($q$
      select d::date::text as date, count(r.id) filter (where r.status = 'Present')::int as present, count(r.id) filter (where r.status <> 'Present')::int as absent
      from generate_series(nexora_admin.school_today() - 6, nexora_admin.school_today(), interval '1 day') d
      left join public.attendance_records r on r.attendance_date = d::date group by d order by d $q$),
    'activity', nexora_admin.rows('select actor_name, action, summary, created_at from nexora_admin.audit_log order by created_at desc limit 8'),
    'scans', nexora_admin.rows($q$ select e.scanned_at, e.result, e.device_id, s.student_name, s.class_name from public.rfid_scan_events e
      left join public.students s on s.id = e.student_id order by e.scanned_at desc limit 6 $q$),
    'announcements', nexora_admin.rows('select id, title, audience, published, publish_at, pinned from public.announcements order by created_at desc limit 5'));
end $$;

create or replace function nexora_admin.a_class_names(p_ctx jsonb, p_body jsonb)
returns jsonb language sql as $$
  select jsonb_build_object('classes', coalesce(jsonb_agg(name order by name), '[]'))
  from (select name from nexora_admin.classes union select distinct class_name from public.students) c;
$$;

-- ===========================================================================
-- Students
-- ===========================================================================
create or replace function nexora_admin.a_students_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'students');
  return jsonb_build_object(
    'students', nexora_admin.rows($q$
      select s.id, s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, s.guardian_email,
             s.created_at, (s.auth_user_id is not null) as has_login,
             (select c.card_uid from public.student_rfid_cards c where c.student_id = s.id and c.active order by c.created_at desc limit 1) as card_uid,
             (select count(*) from nexora_admin.parent_children pc where pc.student_id = s.id)::int as parents
      from public.students s
      where ($1 = '' or s.student_name ilike '%' || $1 || '%' or s.student_code ilike '%' || $1 || '%' or coalesce(s.guardian_name, '') ilike '%' || $1 || '%')
        and ($2 = '' or s.class_name = $2)
      order by s.class_name, s.student_name limit 5000 $q$,
      coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), ''), coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '')),
    'classes', nexora_admin.rows($q$
      select coalesce(c.name, s.class_name) as name, c.grade, c.division, count(s.id)::int as students
      from nexora_admin.classes c full join public.students s on s.class_name = c.name group by 1, 2, 3 order by 1 $q$));
end $$;

create or replace function nexora_admin.a_student_get(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v_student jsonb;
  v_code text;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select to_jsonb(q), q.student_code into v_student, v_code from (
    select s.id, s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, s.guardian_email,
           s.created_at, s.study_hours, s.attendance_pct, (s.auth_user_id is not null) as has_login
    from public.students s where s.id = v_id) q;
  if v_student is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  return jsonb_build_object('student', v_student,
    'cards', nexora_admin.rows('select id, card_uid, active, created_at from public.student_rfid_cards where student_id = $1::bigint order by active desc, created_at desc', v_id::text),
    'parents', nexora_admin.rows($q$ select p.id, p.full_name, p.phone, p.email, pc.relationship, p.active from nexora_admin.parent_children pc
      join nexora_admin.parents p on p.id = pc.parent_id where pc.student_id = $1::bigint order by p.full_name $q$, v_id::text),
    'attendance', nexora_admin.rows('select id, attendance_date, status, is_late, source, scanned_at, device_id from public.attendance_records where student_code = $1 order by attendance_date desc limit 120', v_code),
    'summary', (select jsonb_build_object('days', count(*), 'present', count(*) filter (where status = 'Present'), 'late', count(*) filter (where status = 'Present' and is_late),
      'absent', count(*) filter (where status = 'Absent'), 'leave', count(*) filter (where status = 'Leave')) from public.attendance_records where student_code = v_code));
end $$;

-- Creates or updates the student's portal login (<code>@students.pulse.app)
-- with a bcrypt hash and signs them out everywhere.
create or replace function nexora_admin.save_student_login(p_student_id bigint, p_hash text)
returns void language plpgsql as $$
declare
  v record;
  v_email text;
  v_account uuid;
begin
  select id, student_code, student_name, auth_user_id into v from public.students where id = p_student_id;
  v_email := lower(v.student_code) || '@students.pulse.app';
  if v.auth_user_id is not null then
    update auth.users set encrypted_password = p_hash, email = v_email, email_confirmed_at = coalesce(email_confirmed_at, now()),
      raw_app_meta_data = raw_app_meta_data || '{"role":"student"}', raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v.student_name),
      updated_at = now() where id = v.auth_user_id and deleted_at is null returning id into v_account;
  end if;
  if v_account is null then
    update auth.users set encrypted_password = p_hash, email_confirmed_at = coalesce(email_confirmed_at, now()),
      raw_app_meta_data = raw_app_meta_data || '{"role":"student"}', raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v.student_name),
      updated_at = now() where lower(email) = v_email and deleted_at is null returning id into v_account;
  end if;
  if v_account is null then
    insert into auth.users (email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
    values (v_email, p_hash, now(), '{"role":"student"}', jsonb_build_object('display_name', v.student_name)) returning id into v_account;
  end if;
  update public.students set auth_user_id = v_account where id = p_student_id;
  delete from auth.nexora_sessions where user_id = v_account;
end $$;

-- Gives a student this card and switches off their other cards. A card that
-- belongs to someone else is refused, never silently moved.
create or replace function nexora_admin.assign_card(p_ctx jsonb, p_student_id bigint, p_uid text)
returns void language plpgsql as $$
declare
  v_card record;
  v_name text := (select student_name from public.students where id = p_student_id);
begin
  select c.id, c.active, c.student_id, s.student_name into v_card from public.student_rfid_cards c
  left join public.students s on s.id = c.student_id where c.card_uid = p_uid for update of c;
  if v_card.id is not null and v_card.active and v_card.student_id <> p_student_id then
    perform nexora_admin.fail(format('Card %s already belongs to %s. Deactivate it first.', p_uid, coalesce(v_card.student_name, 'another student')), 'card_in_use');
  end if;
  update public.student_rfid_cards set active = false where student_id = p_student_id and card_uid <> p_uid and active;
  if v_card.id is not null then
    update public.student_rfid_cards set student_id = p_student_id, active = true where id = v_card.id;
  else
    insert into public.student_rfid_cards (student_id, card_uid) values (p_student_id, p_uid);
  end if;
  perform nexora_admin.audit(p_ctx, 'card.assign', 'student', p_student_id::text, format('Card %s assigned to %s', p_uid, v_name));
end $$;

create or replace function nexora_admin.a_student_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'student_name', 120, 'Student name', true);
  v_class text := nexora_admin.j_text(p_body, 'class_name', 60, 'Class', true);
  v_grade text := nexora_admin.j_text(p_body, 'grade', 20, 'Grade');
  v_division text := nexora_admin.j_text(p_body, 'division', 20, 'Division');
  v_gname text := nexora_admin.j_text(p_body, 'guardian_name', 120, 'Guardian name');
  v_gphone text := nexora_admin.j_phone(p_body, 'guardian_phone', 'Guardian phone');
  v_gemail text := nexora_admin.j_email(p_body, 'guardian_email', 'Guardian e-mail');
  v_card text := nexora_admin.j_card(p_body);
  v_wanted text := upper(nexora_admin.j_text(p_body, 'student_code', 40, 'Student ID'));
  v_hash text := case when coalesce(p_body ->> 'password_hash', '') <> '' then nexora_admin.j_bcrypt(p_body, 'password_hash') end;
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Student') end;
  v_before public.students;
  v_student public.students;
  v_prefix text;
begin
  perform nexora_admin.need(p_ctx, 'students');
  if v_wanted is not null and v_wanted !~ '^[A-Z0-9-]{4,40}$' then perform nexora_admin.fail('A student ID is 4 to 40 capital letters, digits or hyphens.'); end if;
  if v_id is not null then
    select * into v_before from public.students where id = v_id for update;
    if v_before.id is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
    update public.students set student_name = v_name, class_name = v_class, grade = v_grade, division = v_division,
      guardian_name = v_gname, guardian_phone = v_gphone, guardian_email = v_gemail where id = v_id returning * into v_student;
    if v_before.student_name <> v_name and v_student.auth_user_id is not null then
      update auth.users set raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v_name) where id = v_student.auth_user_id;
    end if;
    perform nexora_admin.audit(p_ctx, 'student.update', 'student', v_id::text, format('Updated %s (%s)', v_name, v_student.student_code),
      (select jsonb_object_agg(o.key, jsonb_build_object('from', o.value, 'to', n.value))
       from jsonb_each(to_jsonb(v_before)) o join jsonb_each(to_jsonb(v_student)) n on n.key = o.key
       where o.value is distinct from n.value));
  else
    v_prefix := coalesce(nullif(left(regexp_replace(upper(v_class), '[^A-Z0-9]', '', 'g'), 20), ''), 'STU');
    for attempt in 1 .. 12 loop
      insert into public.students (student_code, student_name, class_name, grade, division, guardian_name, guardian_phone, guardian_email)
      values (coalesce(v_wanted, v_prefix || '-' || (1000 + floor(random() * 9000))::int), v_name, v_class, v_grade, v_division, v_gname, v_gphone, v_gemail)
      on conflict (student_code) do nothing returning * into v_student;
      exit when v_student.id is not null;
      if v_wanted is not null then perform nexora_admin.fail(format('Student ID %s is already in use.', v_wanted), 'conflict'); end if;
    end loop;
    if v_student.id is null then perform nexora_admin.fail('Could not create a unique student ID. Try again.'); end if;
    perform nexora_admin.audit(p_ctx, 'student.create', 'student', v_student.id::text, format('Added %s (%s) to %s', v_name, v_student.student_code, v_class));
  end if;
  if v_hash is not null then
    perform nexora_admin.save_student_login(v_student.id, v_hash);
    perform nexora_admin.audit(p_ctx, 'student.password', 'student', v_student.id::text, 'Set the portal password of ' || v_name);
  end if;
  if v_card is not null then perform nexora_admin.assign_card(p_ctx, v_student.id, v_card); end if;
  return jsonb_build_object('ok', true, 'student', jsonb_build_object('id', v_student.id, 'student_code', v_student.student_code,
    'student_name', v_student.student_name, 'class_name', v_student.class_name));
end $$;

create or replace function nexora_admin.a_student_password(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v_hash text := nexora_admin.j_bcrypt(p_body, 'password_hash');
  v_name text;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select student_name into v_name from public.students where id = v_id;
  if v_name is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  perform nexora_admin.save_student_login(v_id, v_hash);
  perform nexora_admin.audit(p_ctx, 'student.password', 'student', v_id::text, 'Set the portal password of ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_student_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v public.students;
  v_removed jsonb;
  n_att int; n_upd int; n_card int;
begin
  perform nexora_admin.need(p_ctx, 'students');
  perform nexora_admin.need_step_up(p_ctx);
  select * into v from public.students where id = v_id for update;
  if v.id is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  delete from public.attendance_records where student_code = v.student_code; get diagnostics n_att = row_count;
  delete from public.student_updates where student_code = v.student_code; get diagnostics n_upd = row_count;
  delete from public.push_subscriptions where student_code = v.student_code;
  delete from public.student_rfid_cards where student_id = v_id; get diagnostics n_card = row_count;
  delete from public.students where id = v_id;
  if v.auth_user_id is not null then
    delete from auth.nexora_sessions where user_id = v.auth_user_id;
    update auth.users set deleted_at = now(), encrypted_password = null where id = v.auth_user_id;
  end if;
  v_removed := jsonb_build_object('attendance', n_att, 'updates', n_upd, 'cards', n_card);
  perform nexora_admin.audit(p_ctx, 'student.delete', 'student', v_id::text, format('Deleted %s (%s, %s)', v.student_name, v.student_code, v.class_name), v_removed);
  return jsonb_build_object('ok', true, 'removed', v_removed);
end $$;

-- [{ student_name, class_name, grade?, division?, guardian_*?, student_code?, card_uid? }]
create or replace function nexora_admin.a_students_import(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_rows jsonb := coalesce(p_body -> 'rows', '[]');
  v_row jsonb;
  v_index int := 0;
  v_results jsonb := '[]';
  v_saved jsonb;
  v_created int := 0;
begin
  perform nexora_admin.need(p_ctx, 'students');
  if jsonb_typeof(v_rows) <> 'array' or jsonb_array_length(v_rows) = 0 then perform nexora_admin.fail('The file has no student rows.'); end if;
  if jsonb_array_length(v_rows) > 2000 then perform nexora_admin.fail('Import at most 2000 students at a time.'); end if;
  for v_row in select * from jsonb_array_elements(v_rows) loop
    v_index := v_index + 1;
    begin
      v_saved := nexora_admin.a_student_save(p_ctx, (v_row - 'id' - 'password_hash'));
      v_results := v_results || jsonb_build_object('row', v_index, 'ok', true, 'student_code', v_saved #>> '{student,student_code}', 'student_name', v_saved #>> '{student,student_name}');
      v_created := v_created + 1;
    exception when others then
      v_results := v_results || jsonb_build_object('row', v_index, 'ok', false, 'error', case when sqlstate = 'P0001' then sqlerrm else 'Could not be saved.' end);
    end;
  end loop;
  perform nexora_admin.audit(p_ctx, 'student.import', 'student', null, format('Imported %s of %s students', v_created, v_index));
  return jsonb_build_object('created', v_created, 'failed', v_index - v_created, 'results', v_results);
end $$;

-- ===========================================================================
-- Teachers (individual accounts; they sign in with login code + access code,
-- which is also their portal password, so the existing server accepts them)
-- ===========================================================================
create or replace function nexora_admin.a_teachers_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  return jsonb_build_object(
    'roles', nexora_admin.rows('select id, name from nexora_admin.teacher_roles order by name'),
    'teachers', nexora_admin.rows($q$
      select t.id, t.full_name, t.email, t.phone, t.login_code, t.subjects, t.classes, t.active, t.created_at, t.role_id, r.name as role,
             u.last_sign_in_at,
             (select count(*) from public.attendance_records a where a.marked_by = t.auth_user_id)::int as attendance_marked,
             (select count(*) from public.assignments a where a.created_by = t.auth_user_id)::int as assignments,
             (select count(*) from public.student_marks m where m.created_by = t.auth_user_id)::int as marks
      from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id left join nexora_admin.teacher_roles r on r.id = t.role_id
      order by t.active desc, t.full_name $q$));
end $$;

create or replace function nexora_admin.a_teacher_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'full_name', 120, 'Name', true);
  v_email text := nexora_admin.j_email(p_body, 'email');
  v_phone text := nexora_admin.j_phone(p_body, 'phone');
  v_subjects text[] := nexora_admin.j_list(p_body, 'subjects', 20, 60, 'subjects');
  v_classes text[] := nexora_admin.j_list(p_body, 'classes', 40, 60, 'classes');
  v_role uuid := case when coalesce(p_body ->> 'role_id', '') <> '' then nexora_admin.j_uuid(p_body, 'role_id', 'Role') end;
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Teacher') end;
  v_login text;
  v_hash text;
  v_user uuid;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  if length(v_name) < 2 then perform nexora_admin.fail('Enter the teacher''s full name.'); end if;
  if v_role is not null and not exists (select 1 from nexora_admin.teacher_roles where id = v_role) then perform nexora_admin.fail('That role no longer exists.'); end if;
  if v_id is not null then
    update nexora_admin.teachers set full_name = v_name, email = v_email, phone = v_phone, subjects = v_subjects, classes = v_classes, role_id = v_role, updated_at = now()
    where id = v_id returning auth_user_id into v_user;
    if not found then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
    if v_user is not null then update auth.users set raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v_name) where id = v_user; end if;
    perform nexora_admin.audit(p_ctx, 'teacher.update', 'teacher', v_id::text, 'Updated teacher ' || v_name,
      jsonb_build_object('subjects', v_subjects, 'classes', v_classes, 'role', (select name from nexora_admin.teacher_roles where id = v_role)));
    return jsonb_build_object('ok', true);
  end if;
  -- New teacher: the browser made the codes and the bcrypt hash of the access code.
  v_login := upper(nexora_admin.j_text(p_body, 'login_code', 40, 'Login code', true));
  if v_login !~ '^[A-Z0-9-]{6,40}$' then perform nexora_admin.fail('A login code is 6 to 40 capital letters, digits or hyphens.'); end if;
  v_hash := nexora_admin.j_bcrypt(p_body, 'access_code_hash');
  if exists (select 1 from nexora_admin.teachers where login_code = v_login)
     or exists (select 1 from auth.users where lower(email) = lower(v_login) || '@teachers.nexora.local' and deleted_at is null) then
    perform nexora_admin.fail(format('Login code %s is already in use.', v_login), 'conflict');
  end if;
  insert into auth.users (email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
  values (lower(v_login) || '@teachers.nexora.local', v_hash, now(), '{"role":"teacher"}', jsonb_build_object('display_name', v_name)) returning id into v_user;
  insert into nexora_admin.teachers (auth_user_id, full_name, email, phone, login_code, access_code_hash, subjects, classes, role_id)
  values (v_user, v_name, v_email, v_phone, v_login, v_hash, v_subjects, v_classes, v_role) returning id into v_id;
  perform nexora_admin.audit(p_ctx, 'teacher.create', 'teacher', v_id::text, format('Added teacher %s (%s)', v_name, v_login));
  return jsonb_build_object('ok', true, 'id', v_id, 'login_code', v_login);
end $$;

create or replace function nexora_admin.a_teacher_reset_code(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v_hash text := nexora_admin.j_bcrypt(p_body, 'access_code_hash');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  perform nexora_admin.need_step_up(p_ctx);
  update nexora_admin.teachers set access_code_hash = v_hash, updated_at = now() where id = v_id returning full_name, login_code, auth_user_id into v;
  if v.full_name is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  update auth.users set encrypted_password = v_hash, updated_at = now() where id = v.auth_user_id;
  delete from auth.nexora_sessions where user_id = v.auth_user_id;
  perform nexora_admin.audit(p_ctx, 'teacher.reset_code', 'teacher', v_id::text, format('New access code for %s; their sessions were ended', v.full_name));
  return jsonb_build_object('ok', true, 'login_code', v.login_code);
end $$;

create or replace function nexora_admin.a_teacher_active(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v_active boolean := nexora_admin.j_bool(p_body, 'active');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  update nexora_admin.teachers set active = v_active, updated_at = now() where id = v_id returning full_name, auth_user_id into v;
  if v.full_name is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  update auth.users set banned_until = case when v_active then null else 'infinity'::timestamptz end where id = v.auth_user_id;
  if not v_active then delete from auth.nexora_sessions where user_id = v.auth_user_id; end if;
  perform nexora_admin.audit(p_ctx, case when v_active then 'teacher.activate' else 'teacher.deactivate' end, 'teacher', v_id::text,
    format('%s teacher %s', case when v_active then 'Activated' else 'Deactivated' end, v.full_name));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_teacher_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  perform nexora_admin.need_step_up(p_ctx);
  delete from nexora_admin.teachers where id = v_id returning full_name, login_code, auth_user_id into v;
  if v.full_name is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  delete from auth.nexora_sessions where user_id = v.auth_user_id;
  update auth.users set deleted_at = now(), banned_until = 'infinity', encrypted_password = null where id = v.auth_user_id;
  perform nexora_admin.audit(p_ctx, 'teacher.delete', 'teacher', v_id::text, format('Removed teacher %s (%s)', v.full_name, v.login_code));
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Parents (contact records linked to children)
-- ===========================================================================
create or replace function nexora_admin.a_parents_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'parents');
  return jsonb_build_object('parents', nexora_admin.rows($q$
    select p.id, p.full_name, p.phone, p.email, p.address, p.notes, p.active, p.created_at,
           coalesce((select jsonb_agg(jsonb_build_object('student_id', s.id, 'student_name', s.student_name, 'student_code', s.student_code,
                       'class_name', s.class_name, 'relationship', pc.relationship) order by s.student_name)
                     from nexora_admin.parent_children pc join public.students s on s.id = pc.student_id where pc.parent_id = p.id), '[]') as children,
           (select max(l.created_at) from nexora_admin.parent_access_log l join nexora_admin.parent_children pc on pc.parent_id = p.id
             join public.students s on s.id = pc.student_id where l.student_code = s.student_code and l.success) as last_portal_visit
    from nexora_admin.parents p
    where $1 = '' or p.full_name ilike '%' || $1 || '%' or coalesce(p.phone, '') ilike '%' || $1 || '%' or coalesce(p.email, '') ilike '%' || $1 || '%'
       or exists (select 1 from nexora_admin.parent_children pc join public.students s on s.id = pc.student_id
                  where pc.parent_id = p.id and (s.student_name ilike '%' || $1 || '%' or s.student_code ilike '%' || $1 || '%'))
    order by p.active desc, p.full_name limit 5000 $q$, coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '')));
end $$;

create or replace function nexora_admin.a_parent_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'full_name', 120, 'Name', true);
  v_phone text := nexora_admin.j_phone(p_body, 'phone');
  v_email text := nexora_admin.j_email(p_body, 'email');
  v_address text := nexora_admin.j_text(p_body, 'address', 300, 'Address');
  v_notes text := nexora_admin.j_long(p_body, 'notes', 1000, 'Notes');
  v_active boolean := coalesce((p_body ->> 'active')::boolean, true);
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Parent') end;
  v_child jsonb;
  v_count int := 0;
begin
  perform nexora_admin.need(p_ctx, 'parents');
  if length(v_name) < 2 then perform nexora_admin.fail('Enter the parent''s full name.'); end if;
  if jsonb_typeof(p_body -> 'children') = 'array' and jsonb_array_length(p_body -> 'children') > 20 then perform nexora_admin.fail('Link at most 20 children.'); end if;
  if v_id is not null then
    update nexora_admin.parents set full_name = v_name, phone = v_phone, email = v_email, address = v_address, notes = v_notes, active = v_active, updated_at = now() where id = v_id;
    if not found then perform nexora_admin.fail('Parent not found.', 'not_found'); end if;
  else
    insert into nexora_admin.parents (full_name, phone, email, address, notes, active) values (v_name, v_phone, v_email, v_address, v_notes, v_active) returning id into v_id;
  end if;
  delete from nexora_admin.parent_children where parent_id = v_id;
  for v_child in select * from jsonb_array_elements(coalesce(p_body -> 'children', '[]')) loop
    if not exists (select 1 from public.students where id = nexora_admin.j_id(v_child, 'student_id', 'Child')) then
      perform nexora_admin.fail('One of the linked children no longer exists.');
    end if;
    insert into nexora_admin.parent_children (parent_id, student_id, relationship)
    values (v_id, (v_child ->> 'student_id')::bigint, nexora_admin.j_text(v_child, 'relationship', 40, 'Relationship')) on conflict do nothing;
    v_count := v_count + 1;
  end loop;
  perform nexora_admin.audit(p_ctx, case when p_body ? 'id' and coalesce(p_body ->> 'id', '') <> '' then 'parent.update' else 'parent.create' end, 'parent', v_id::text,
    format('%s parent %s (%s linked child%s)', case when coalesce(p_body ->> 'id', '') <> '' then 'Updated' else 'Added' end, v_name, v_count, case when v_count = 1 then '' else 'ren' end));
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function nexora_admin.a_parent_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Parent');
  v_name text;
begin
  perform nexora_admin.need(p_ctx, 'parents');
  perform nexora_admin.need_step_up(p_ctx);
  delete from nexora_admin.parents where id = v_id returning full_name into v_name;
  if v_name is null then perform nexora_admin.fail('Parent not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'parent.delete', 'parent', v_id::text, 'Deleted parent record ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_parent_activity(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'parents');
  return jsonb_build_object('activity', nexora_admin.rows($q$
    select l.created_at, l.success, s.student_name, s.student_code from nexora_admin.parent_access_log l
    join public.students s on s.student_code = l.student_code
    join nexora_admin.parent_children pc on pc.student_id = s.id and pc.parent_id = $1::bigint
    order by l.created_at desc limit 200 $q$, nexora_admin.j_id(p_body, 'id', 'Parent')::text));
end $$;

-- ===========================================================================
-- Attendance and RFID
-- ===========================================================================
create or replace function nexora_admin.a_attendance_overview(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_from date := coalesce(nexora_admin.j_date(p_body, 'from', 'Start date'), nexora_admin.school_today() - 29);
  v_to date := coalesce(nexora_admin.j_date(p_body, 'to', 'End date'), nexora_admin.school_today());
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_days jsonb;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  v_days := nexora_admin.rows($q$
    select r.attendance_date::text as date, count(*) filter (where r.status = 'Present')::int as present,
           count(*) filter (where r.status = 'Present' and r.is_late)::int as late, count(*) filter (where r.status = 'Absent')::int as absent,
           count(*) filter (where r.status = 'Leave')::int as leave
    from public.attendance_records r join public.students s on s.student_code = r.student_code
    where r.attendance_date between $1::date and $2::date and ($3 = '' or s.class_name = $3)
    group by r.attendance_date order by r.attendance_date $q$, v_from::text, v_to::text, v_class);
  return jsonb_build_object('by_day', v_days,
    'by_class', nexora_admin.rows($q$
      select s.class_name, count(distinct s.id)::int as students, count(r.id) filter (where r.status = 'Present')::int as present,
             count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late, count(r.id) filter (where r.status = 'Absent')::int as absent,
             count(r.id) filter (where r.status = 'Leave')::int as leave
      from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date between $1::date and $2::date
      where ($3 = '' or s.class_name = $3) group by s.class_name order by s.class_name $q$, v_from::text, v_to::text, v_class),
    'totals', (select jsonb_build_object('present', coalesce(sum((d ->> 'present')::int), 0), 'late', coalesce(sum((d ->> 'late')::int), 0),
      'absent', coalesce(sum((d ->> 'absent')::int), 0), 'leave', coalesce(sum((d ->> 'leave')::int), 0)) from jsonb_array_elements(v_days) d));
end $$;

create or replace function nexora_admin.a_attendance_records(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_date date := coalesce(nexora_admin.j_date(p_body, 'date', 'Date'), nexora_admin.school_today());
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object('date', v_date, 'records', nexora_admin.rows($q$
    select s.id as student_id, s.student_code, s.student_name, s.class_name, r.id, r.status, r.is_late, r.source, r.scanned_at, r.device_id, r.created_at
    from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date = $1::date
    where ($2 = '' or s.class_name = $2) and ($3 = '' or s.student_name ilike '%' || $3 || '%' or s.student_code ilike '%' || $3 || '%')
    order by s.class_name, s.student_name limit 5000 $q$, v_date::text,
    coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), ''), coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '')));
end $$;

create or replace function nexora_admin.a_attendance_correct(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_date date := nexora_admin.j_date(p_body, 'date', 'Date', true);
  v_code text := upper(nexora_admin.j_text(p_body, 'student_code', 40, 'Student', true));
  v_status text := p_body ->> 'status';
  v_late boolean;
  v_reason text := nexora_admin.j_text(p_body, 'reason', 300, 'Reason', true);
  v_name text;
  v_before jsonb;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  if v_status is null or v_status not in ('Present', 'Absent', 'Leave') then perform nexora_admin.fail('Status must be Present, Absent or Leave.'); end if;
  v_late := v_status = 'Present' and nexora_admin.j_bool(p_body, 'is_late');
  select student_name into v_name from public.students where student_code = v_code;
  if v_name is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  select jsonb_build_object('status', status, 'is_late', is_late, 'source', source) into v_before
  from public.attendance_records where student_code = v_code and attendance_date = v_date for update;
  insert into public.attendance_records (student_code, attendance_date, status, is_late, source, marked_by)
  values (v_code, v_date, v_status, v_late, 'manual', null)
  on conflict (student_code, attendance_date) do update set status = excluded.status, is_late = excluded.is_late;
  perform nexora_admin.audit(p_ctx, 'attendance.correct', 'attendance', v_code || ':' || v_date,
    format('%s on %s: %s → %s%s', v_name, v_date, coalesce((v_before ->> 'status') || case when (v_before ->> 'is_late')::boolean then ' (late)' else '' end, 'not marked'),
      v_status, case when v_late then ' (late)' else '' end),
    jsonb_build_object('reason', v_reason, 'before', v_before, 'after', jsonb_build_object('status', v_status, 'is_late', v_late)));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_attendance_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Record');
  v_reason text := nexora_admin.j_text(p_body, 'reason', 300, 'Reason', true);
  v jsonb;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  perform nexora_admin.need_step_up(p_ctx);
  delete from public.attendance_records where id = v_id
  returning jsonb_build_object('student_code', student_code, 'date', attendance_date, 'status', status, 'is_late', is_late, 'source', source) into v;
  if v is null then perform nexora_admin.fail('Record not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'attendance.delete', 'attendance', (v ->> 'student_code') || ':' || (v ->> 'date'),
    format('Deleted the %s record of %s', v ->> 'date', v ->> 'student_code'), jsonb_build_object('reason', v_reason, 'before', v));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_rfid_overview(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object(
    'devices', nexora_admin.rows($q$ select device_id, firmware_version, wifi_rssi, queued_scans, last_seen_at, last_scan_at,
      last_seen_at > now() - interval '10 minutes' as online from public.rfid_devices order by device_id $q$),
    'scans', nexora_admin.rows($q$ select e.id, e.card_uid, e.device_id, e.result, e.scanned_at, e.is_late, s.student_name, s.class_name
      from public.rfid_scan_events e left join public.students s on s.id = e.student_id
      where e.attendance_date = nexora_admin.school_today() order by e.scanned_at desc limit 300 $q$),
    'unknown', nexora_admin.rows($q$ select e.card_uid, count(*)::int as taps, max(e.scanned_at) as last_tap from public.rfid_scan_events e
      where e.result = 'unregistered_card' and e.scanned_at > now() - interval '14 days'
        and not exists (select 1 from public.student_rfid_cards c where c.card_uid = e.card_uid and c.active)
      group by e.card_uid order by max(e.scanned_at) desc limit 50 $q$),
    'cards', nexora_admin.rows($q$ select c.id, c.card_uid, c.active, c.created_at, s.id as student_id, s.student_name, s.student_code, s.class_name
      from public.student_rfid_cards c join public.students s on s.id = c.student_id order by c.active desc, s.class_name, s.student_name limit 5000 $q$),
    'duplicates', nexora_admin.rows($q$ select s.id as student_id, s.student_name, s.class_name, array_agg(c.card_uid order by c.created_at) as cards
      from public.student_rfid_cards c join public.students s on s.id = c.student_id where c.active group by s.id having count(*) > 1 $q$));
end $$;

create or replace function nexora_admin.a_card_assign(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_uid text := nexora_admin.j_card(p_body);
  v_id bigint := nexora_admin.j_id(p_body, 'student_id', 'Student');
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  if v_uid is null then perform nexora_admin.fail('Enter the card UID.'); end if;
  if not exists (select 1 from public.students where id = v_id) then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  perform nexora_admin.assign_card(p_ctx, v_id, v_uid);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_card_active(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_active boolean := nexora_admin.j_bool(p_body, 'active');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  select c.id, c.card_uid, c.student_id, s.student_name into v from public.student_rfid_cards c join public.students s on s.id = c.student_id
  where c.id = nexora_admin.j_id(p_body, 'id', 'Card') for update of c;
  if v.id is null then perform nexora_admin.fail('Card not found.', 'not_found'); end if;
  if v_active then update public.student_rfid_cards set active = false where student_id = v.student_id and id <> v.id and active; end if;
  update public.student_rfid_cards set active = v_active where id = v.id;
  perform nexora_admin.audit(p_ctx, case when v_active then 'card.activate' else 'card.deactivate' end, 'card', v.id::text,
    format('Card %s of %s %s', v.card_uid, v.student_name, case when v_active then 'activated' else 'deactivated' end));
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Content: announcements, resources (files up to ~700 KB through the server)
-- ===========================================================================
create or replace function nexora_admin.a_announcements_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'content');
  return jsonb_build_object('announcements', nexora_admin.rows('select * from public.announcements order by pinned desc, created_at desc limit 500'));
end $$;

create or replace function nexora_admin.a_announcement_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_title text := nexora_admin.j_text(p_body, 'title', 160, 'Title', true);
  v_text text := nexora_admin.j_long(p_body, 'body', 5000, 'Message');
  v_audience text[] := nexora_admin.j_audience(p_body);
  v_class text := nexora_admin.j_text(p_body, 'class_name', 60, 'Class');
  v_at timestamptz := nexora_admin.j_time(p_body, 'publish_at', 'Publish from');
  v_until timestamptz := nexora_admin.j_time(p_body, 'expires_at', 'Show until');
  v_published boolean := nexora_admin.j_bool(p_body, 'published');
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Announcement') end;
begin
  perform nexora_admin.need(p_ctx, 'content');
  if v_text is null then perform nexora_admin.fail('Write the announcement.'); end if;
  if v_at is not null and v_until is not null and v_until <= v_at then perform nexora_admin.fail('The end must be after the start.'); end if;
  if v_id is not null then
    update public.announcements set title = v_title, body = v_text, audience = v_audience, class_name = v_class, pinned = nexora_admin.j_bool(p_body, 'pinned'),
      published = v_published, publish_at = coalesce(v_at, publish_at), expires_at = v_until, updated_at = now() where id = v_id;
    if not found then perform nexora_admin.fail('Announcement not found.', 'not_found'); end if;
  else
    insert into public.announcements (title, body, audience, class_name, pinned, published, publish_at, expires_at)
    values (v_title, v_text, v_audience, v_class, nexora_admin.j_bool(p_body, 'pinned'), v_published, coalesce(v_at, now()), v_until) returning id into v_id;
  end if;
  perform nexora_admin.audit(p_ctx, case when coalesce(p_body ->> 'id', '') <> '' then 'announcement.update' else 'announcement.create' end, 'announcement', v_id::text,
    case when v_published then 'Published: ' else 'Saved draft: ' end || v_title, jsonb_build_object('audience', v_audience, 'class_name', v_class));
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function nexora_admin.a_announcement_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Announcement');
  v_title text;
begin
  perform nexora_admin.need(p_ctx, 'content');
  delete from public.announcements where id = v_id returning title into v_title;
  if v_title is null then perform nexora_admin.fail('Announcement not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'announcement.delete', 'announcement', v_id::text, 'Deleted announcement: ' || v_title);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_resources_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'content');
  return jsonb_build_object('resources', nexora_admin.rows($q$ select id, title, description, kind, body, url, file_name, mime_type, size_bytes, folder,
    audience, class_name, published, created_at, updated_at from public.school_resources order by folder nulls first, title limit 2000 $q$));
end $$;

create or replace function nexora_admin.a_resource_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_kind text := p_body ->> 'kind';
  v_title text := nexora_admin.j_text(p_body, 'title', 160, 'Title', true);
  v_desc text := nexora_admin.j_long(p_body, 'description', 2000, 'Description');
  v_folder text := nexora_admin.j_text(p_body, 'folder', 60, 'Folder');
  v_audience text[] := nexora_admin.j_audience(p_body);
  v_class text := nexora_admin.j_text(p_body, 'class_name', 60, 'Class');
  v_published boolean := nexora_admin.j_bool(p_body, 'published');
  v_note text;
  v_url text;
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Resource') end;
  v_file_name text;
  v_mime text;
  v_data bytea;
begin
  perform nexora_admin.need(p_ctx, 'content');
  if v_kind is null or v_kind not in ('note', 'link', 'file') then perform nexora_admin.fail('Choose a note, a link or a file.'); end if;
  if v_kind = 'note' then
    v_note := nexora_admin.j_long(p_body, 'body', 20000, 'Note');
    if v_note is null then perform nexora_admin.fail('Write the note.'); end if;
  elsif v_kind = 'link' then
    v_url := nexora_admin.j_text(p_body, 'url', 1000, 'Link', true);
    if v_url !~ '^https://[^\s]+$' then perform nexora_admin.fail('Links must start with https://'); end if;
  end if;
  if v_kind = 'file' and coalesce(p_body ->> 'file_data', '') <> '' then
    v_file_name := regexp_replace(nexora_admin.j_text(p_body, 'file_name', 200, 'File name', true), '[\\/:*?"<>|]', '_', 'g');
    v_mime := lower(nexora_admin.j_text(p_body, 'mime_type', 120, 'File type', true));
    if v_mime !~ '^(application/pdf|image/(png|jpeg|gif|webp)|text/plain|text/csv|application/(msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|vnd\.ms-excel|vnd\.ms-powerpoint|zip))$' then
      perform nexora_admin.fail('Upload a PDF, image, text, CSV, Word, Excel, PowerPoint or ZIP file.');
    end if;
    begin
      v_data := decode(p_body ->> 'file_data', 'base64');
    exception when others then
      perform nexora_admin.fail('The file could not be read.');
    end;
    if length(v_data) = 0 or length(v_data) > 5242880 then perform nexora_admin.fail('Files must be 5 MB or smaller.', 'file_too_large'); end if;
  end if;
  if v_id is not null then
    update public.school_resources set title = v_title, description = v_desc, folder = v_folder, audience = v_audience, class_name = v_class,
      published = v_published, body = v_note, url = v_url, updated_at = now() where id = v_id and kind = v_kind;
    if not found then perform nexora_admin.fail('Resource not found.', 'not_found'); end if;
  else
    if v_kind = 'file' and v_data is null then perform nexora_admin.fail('Choose a file to upload.'); end if;
    insert into public.school_resources (title, description, folder, audience, class_name, published, body, url, kind)
    values (v_title, v_desc, v_folder, v_audience, v_class, v_published, v_note, v_url, v_kind) returning id into v_id;
  end if;
  if v_data is not null then
    update public.school_resources set file_name = v_file_name, mime_type = v_mime, size_bytes = length(v_data) where id = v_id;
    insert into nexora_admin.resource_files (resource_id, data) values (v_id, v_data) on conflict (resource_id) do update set data = excluded.data;
  end if;
  perform nexora_admin.audit(p_ctx, case when coalesce(p_body ->> 'id', '') <> '' then 'resource.update' else 'resource.create' end, 'resource', v_id::text,
    format('%s %s: %s', case when v_published then 'Published' else 'Saved' end, v_kind, v_title),
    case when v_data is not null then jsonb_build_object('file', v_file_name, 'bytes', length(v_data)) end);
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function nexora_admin.a_resource_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Resource');
  v_title text;
begin
  perform nexora_admin.need(p_ctx, 'content');
  delete from public.school_resources where id = v_id returning title into v_title;
  if v_title is null then perform nexora_admin.fail('Resource not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'resource.delete', 'resource', v_id::text, 'Deleted resource: ' || v_title);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_resource_download(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  perform nexora_admin.need(p_ctx, 'content');
  select jsonb_build_object('file_name', r.file_name, 'mime_type', r.mime_type, 'data', encode(f.data, 'base64')) into v
  from public.school_resources r join nexora_admin.resource_files f on f.resource_id = r.id where r.id = nexora_admin.j_id(p_body, 'id', 'Resource');
  if v is null then perform nexora_admin.fail('File not found.', 'not_found'); end if;
  return v;
end $$;

-- ===========================================================================
-- Notices (in-app): a pinned announcement for the audience, with a history.
-- Phone push notifications need the updated server; see docs/admin-hub.md.
-- ===========================================================================
create or replace function nexora_admin.a_notify_send(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_title text := nexora_admin.j_text(p_body, 'title', 80, 'Title', true);
  v_message text := nexora_admin.j_text(p_body, 'message', 300, 'Message', true);
  v_who text := p_body ->> 'audience';
  v_target text := coalesce(nexora_admin.j_text(p_body, 'target', 160, 'Target'), 'ALL');
  v_class text;
  v_audience text[];
  v_reach int;
begin
  perform nexora_admin.need(p_ctx, 'notifications');
  if v_who is null or v_who not in ('all', 'students', 'teachers', 'parents') then perform nexora_admin.fail('Choose who receives the notice.'); end if;
  if v_who = 'teachers' then v_target := 'ALL'; end if;
  if v_target <> 'ALL' and v_target !~ '^CLASS:.{1,60}$' then perform nexora_admin.fail('Notices go to the whole school or one class.'); end if;
  v_class := case when v_target like 'CLASS:%' then substr(v_target, 7) end;
  v_audience := case v_who when 'all' then array['students', 'teachers', 'parents'] else array[v_who] end;
  insert into public.announcements (title, body, audience, class_name, pinned, published, publish_at, expires_at)
  values ('🔔 ' || v_title, v_message, v_audience, v_class, true, true, now(), now() + interval '7 days');
  select count(*) into v_reach from public.students where v_class is null or class_name = v_class;
  insert into nexora_admin.notifications (title, message, audience, target, devices, sent, status, created_by)
  values (v_title, v_message, v_who, v_target, v_reach, v_reach, 'posted', (p_ctx ->> 'account_id')::uuid);
  perform nexora_admin.audit(p_ctx, 'notification.send', 'notification', null, format('Posted notice "%s" to %s%s', v_title, v_who,
    case when v_class is not null then ' (class ' || v_class || ')' else '' end));
  return jsonb_build_object('ok', true, 'status', 'posted');
end $$;

create or replace function nexora_admin.a_notify_history(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'notifications');
  return jsonb_build_object('configured', false,
    'devices', nexora_admin.rows('select role, count(*)::int as devices from public.push_subscriptions group by role order by role'),
    'history', nexora_admin.rows($q$ select n.id, n.title, n.message, n.audience, n.target, n.devices, n.sent, n.status, n.created_at, a.display_name as sent_by
      from nexora_admin.notifications n left join nexora_admin.accounts a on a.id = n.created_by order by n.created_at desc limit 200 $q$));
end $$;

-- ===========================================================================
-- Reports
-- ===========================================================================
-- The column names of a query, in order (jsonb would sort them, json keeps them).
create or replace function nexora_admin.columns_of(p_sql text, variadic p_args text[] default '{}')
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  execute format('select to_jsonb(array(select json_object_keys(row_to_json(x)))) from (select * from (%s) y limit 1) x', p_sql) into v
    using p_args[1], p_args[2], p_args[3], p_args[4], p_args[5], p_args[6];
  return coalesce(v, '[]');
end $$;

create or replace function nexora_admin.a_report(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_kind text := p_body ->> 'kind';
  v_from text := coalesce(nexora_admin.j_date(p_body, 'from', 'Start date'), nexora_admin.school_today() - 29)::text;
  v_to text := coalesce(nexora_admin.j_date(p_body, 'to', 'End date'), nexora_admin.school_today())::text;
  v_span text := 'between $1::date and $2::date';
  v_sql text;
begin
  if v_kind is null or v_kind not in ('students', 'teachers', 'parents', 'attendance', 'class_attendance', 'monthly', 'activity') then
    perform nexora_admin.fail('Unknown report.');
  end if;
  if v_kind = 'activity' then perform nexora_admin.need(p_ctx, 'security'); else perform nexora_admin.need(p_ctx, 'reports'); end if;
  v_sql := case v_kind
    when 'students' then format($q$
      select s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, (s.auth_user_id is not null) as has_login,
             (select c.card_uid from public.student_rfid_cards c where c.student_id = s.id and c.active limit 1) as card_uid,
             (select count(*) from public.attendance_records r where r.student_code = s.student_code and r.attendance_date %1$s and r.status = 'Present')::int as present_days,
             (select count(*) from public.attendance_records r where r.student_code = s.student_code and r.attendance_date %1$s)::int as recorded_days
      from public.students s order by s.class_name, s.student_name $q$, v_span)
    when 'teachers' then format($q$
      select t.full_name, t.login_code, r2.name as role, t.email, t.phone, array_to_string(t.subjects, ', ') as subjects, array_to_string(t.classes, ', ') as classes,
             t.active, u.last_sign_in_at,
             (select count(*) from public.attendance_records r where r.marked_by = t.auth_user_id and r.attendance_date %1$s)::int as attendance_marked,
             (select count(*) from public.assignments a where a.created_by = t.auth_user_id)::int as assignments
      from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id left join nexora_admin.teacher_roles r2 on r2.id = t.role_id
      order by t.full_name $q$, v_span)
    when 'parents' then format($q$
      select p.full_name, p.phone, p.email, p.active, string_agg(s.student_name || ' (' || s.class_name || ')', '; ' order by s.student_name) as children,
             (select count(*) from nexora_admin.parent_access_log l join nexora_admin.parent_children pc2 on pc2.parent_id = p.id
               join public.students s2 on s2.id = pc2.student_id where l.student_code = s2.student_code and l.success and l.created_at::date %1$s)::int as portal_visits
      from nexora_admin.parents p left join nexora_admin.parent_children pc on pc.parent_id = p.id left join public.students s on s.id = pc.student_id
      group by p.id order by p.full_name $q$, v_span)
    when 'attendance' then format($q$
      select r.attendance_date::text as date, s.class_name, s.student_code, s.student_name, r.status, r.is_late, r.source, r.scanned_at
      from public.attendance_records r join public.students s on s.student_code = r.student_code
      where r.attendance_date %1$s order by r.attendance_date desc, s.class_name, s.student_name limit 20000 $q$, v_span)
    when 'class_attendance' then format($q$
      select s.class_name, count(distinct s.id)::int as students, count(r.id) filter (where r.status = 'Present')::int as present,
             count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late, count(r.id) filter (where r.status = 'Absent')::int as absent,
             count(r.id) filter (where r.status = 'Leave')::int as leave,
             round(100.0 * count(r.id) filter (where r.status = 'Present') / nullif(count(r.id), 0), 1) as attendance_rate
      from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date %1$s
      group by s.class_name order by s.class_name $q$, v_span)
    when 'monthly' then $q$
      select to_char(date_trunc('month', r.attendance_date), 'YYYY-MM') as month, s.class_name, count(distinct r.attendance_date)::int as school_days,
             count(*) filter (where r.status = 'Present')::int as present, count(*) filter (where r.status = 'Present' and r.is_late)::int as late,
             count(*) filter (where r.status <> 'Present')::int as absent_or_leave,
             round(100.0 * count(*) filter (where r.status = 'Present') / nullif(count(*), 0), 1) as attendance_rate
      from public.attendance_records r join public.students s on s.student_code = r.student_code
      where r.attendance_date > nexora_admin.school_today() - interval '12 months' group by 1, 2 order by 1 desc, 2 $q$
    when 'activity' then format($q$
      select created_at, actor_name, action, summary, target_type, target_id from nexora_admin.audit_log
      where created_at::date %1$s order by created_at desc limit 5000 $q$, v_span)
  end;
  return jsonb_build_object('rows', nexora_admin.rows(v_sql, v_from, v_to), 'columns', nexora_admin.columns_of(v_sql, v_from, v_to));
end $$;

-- ===========================================================================
-- Overall data explorer: browse any record type with search, class and date
-- filters, paging and totals.
-- ===========================================================================
create or replace function nexora_admin.a_explore(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_set text := p_body ->> 'dataset';
  v_search text := coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '');
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_from text := coalesce(nexora_admin.j_date(p_body, 'from', 'Start date')::text, '');
  v_to text := coalesce(nexora_admin.j_date(p_body, 'to', 'End date')::text, '');
  v_limit int := least(500, greatest(1, coalesce((p_body ->> 'limit')::int, 100)));
  v_offset int := greatest(0, coalesce((p_body ->> 'offset')::int, 0));
  v_sql text;
  v_total bigint;
  v_rows jsonb;
  -- $1 search, $2 class, $3 from, $4 to
  c_date text := '($3 = '''' or %1$s >= $3::date) and ($4 = '''' or %1$s <= $4::date)';
begin
  perform nexora_admin.need(p_ctx, 'data');
  v_sql := case v_set
    when 'students' then $q$ select s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, s.guardian_email,
        (s.auth_user_id is not null) as has_login, s.created_at::date as added from public.students s
        where ($1 = '' or s.student_name ilike '%'||$1||'%' or s.student_code ilike '%'||$1||'%' or coalesce(s.guardian_name,'') ilike '%'||$1||'%')
          and ($2 = '' or s.class_name = $2) and ($3 = '' or s.created_at::date >= $3::date) and ($4 = '' or s.created_at::date <= $4::date)
        order by s.class_name, s.student_name $q$
    when 'attendance' then format($q$ select r.attendance_date as date, s.class_name, s.student_code, s.student_name, r.status, r.is_late, r.source, r.scanned_at, r.device_id
        from public.attendance_records r join public.students s on s.student_code = r.student_code
        where ($1 = '' or s.student_name ilike '%%'||$1||'%%' or s.student_code ilike '%%'||$1||'%%' or r.status ilike $1) and ($2 = '' or s.class_name = $2) and %s
        order by r.attendance_date desc, s.class_name, s.student_name $q$, format(c_date, 'r.attendance_date'))
    when 'rfid_taps' then format($q$ select e.scanned_at, e.card_uid, e.device_id, e.result, e.is_late, s.student_name, s.class_name
        from public.rfid_scan_events e left join public.students s on s.id = e.student_id
        where ($1 = '' or coalesce(s.student_name,'') ilike '%%'||$1||'%%' or e.card_uid ilike '%%'||$1||'%%' or e.device_id ilike '%%'||$1||'%%')
          and ($2 = '' or s.class_name = $2) and %s order by e.scanned_at desc $q$, format(c_date, 'e.attendance_date'))
    when 'marks' then format($q$ select m.assessed_on, s.class_name, s.student_code, s.student_name, m.exam_name, m.subject, m.marks_obtained, m.marks_total,
        round(100.0 * m.marks_obtained / nullif(m.marks_total, 0), 1) as percent, m.teacher_note
        from public.student_marks m join public.students s on s.id = m.student_id
        where ($1 = '' or s.student_name ilike '%%'||$1||'%%' or m.subject ilike '%%'||$1||'%%' or m.exam_name ilike '%%'||$1||'%%') and ($2 = '' or s.class_name = $2) and %s
        order by m.assessed_on desc, s.class_name, s.student_name $q$, format(c_date, 'm.assessed_on'))
    when 'homework' then format($q$ select a.due_date, a.title, a.subject, a.target_code,
        (select count(*) from public.student_updates u where u.assignment_id = a.id and u.status = 'Completed')::int as completed, a.created_at::date as created
        from public.assignments a
        where ($1 = '' or a.title ilike '%%'||$1||'%%' or coalesce(a.subject,'') ilike '%%'||$1||'%%') and ($2 = '' or a.target_code in ('ALL', 'CLASS:'||$2)) and %s
        order by a.due_date desc nulls last $q$, format(c_date, 'a.due_date'))
    when 'homework_status' then format($q$ select u.updated_at, s.class_name, u.student_code, coalesce(s.student_name, u.student_name) as student_name,
        coalesce(a.title, u.assignment_title) as assignment, u.status, u.student_note
        from public.student_updates u left join public.students s on s.student_code = u.student_code left join public.assignments a on a.id = u.assignment_id
        where ($1 = '' or coalesce(s.student_name,'') ilike '%%'||$1||'%%' or coalesce(a.title,'') ilike '%%'||$1||'%%' or u.status ilike $1) and ($2 = '' or s.class_name = $2) and %s
        order by u.updated_at desc $q$, format(c_date, 'u.updated_at::date'))
    when 'exams' then format($q$ select e.starts_at, e.title, e.subject, e.duration_minutes, e.status, e.created_by_role,
        (select count(*) from public.nexora_exam_targets t where t.exam_id = e.id)::int as students
        from public.nexora_exams e where ($1 = '' or e.title ilike '%%'||$1||'%%' or coalesce(e.subject,'') ilike '%%'||$1||'%%') and %s
        order by e.starts_at desc nulls last $q$, format(c_date, 'e.starts_at::date'))
    when 'timetable' then $q$ select t.day_of_week, t.start_time, t.end_time, t.title, t.period_type, t.room, t.note from public.pulse_timetable t
        where ($1 = '' or t.title ilike '%'||$1||'%' or coalesce(t.room,'') ilike '%'||$1||'%' or t.day_of_week ilike $1)
        order by array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], t.day_of_week), t.start_time $q$
    when 'teachers' then $q$ select t.full_name, t.login_code, r.name as role, t.email, t.phone, array_to_string(t.subjects, ', ') as subjects,
        array_to_string(t.classes, ', ') as classes, t.active, u.last_sign_in_at
        from nexora_admin.teachers t left join nexora_admin.teacher_roles r on r.id = t.role_id left join auth.users u on u.id = t.auth_user_id
        where ($1 = '' or t.full_name ilike '%'||$1||'%' or t.login_code ilike '%'||$1||'%') and ($2 = '' or $2 = any (t.classes)) order by t.full_name $q$
    when 'parents' then $q$ select p.full_name, p.phone, p.email, p.active, string_agg(s.student_name || ' (' || s.class_name || ')', '; ' order by s.student_name) as children
        from nexora_admin.parents p left join nexora_admin.parent_children pc on pc.parent_id = p.id left join public.students s on s.id = pc.student_id
        where ($1 = '' or p.full_name ilike '%'||$1||'%' or coalesce(p.phone,'') ilike '%'||$1||'%' or coalesce(s.student_name,'') ilike '%'||$1||'%')
          and ($2 = '' or s.class_name = $2) group by p.id order by p.full_name $q$
    when 'announcements' then format($q$ select a.publish_at, a.title, array_to_string(a.audience, ', ') as audience, a.class_name, a.published, a.pinned, a.expires_at
        from public.announcements a where ($1 = '' or a.title ilike '%%'||$1||'%%' or a.body ilike '%%'||$1||'%%') and ($2 = '' or a.class_name = $2) and %s
        order by a.publish_at desc $q$, format(c_date, 'a.publish_at::date'))
    when 'audit' then format($q$ select l.created_at, l.actor_name, l.action, l.summary from nexora_admin.audit_log l
        where ($1 = '' or l.summary ilike '%%'||$1||'%%' or l.action ilike '%%'||$1||'%%' or coalesce(l.actor_name,'') ilike '%%'||$1||'%%') and %s
        order by l.created_at desc $q$, format(c_date, 'l.created_at::date'))
  end;
  if v_sql is null then perform nexora_admin.fail('Unknown data set.'); end if;
  if v_set = 'audit' then perform nexora_admin.need(p_ctx, 'security'); end if;
  execute format('select count(*) from (%s) q', v_sql) into v_total using v_search, v_class, v_from, v_to;
  execute format('select coalesce(jsonb_agg(q), ''[]'') from (select * from (%s) x limit %s offset %s) q', v_sql, v_limit, v_offset)
    into v_rows using v_search, v_class, v_from, v_to;
  return jsonb_build_object('rows', v_rows, 'total', v_total, 'limit', v_limit, 'offset', v_offset,
    'columns', nexora_admin.columns_of(v_sql, v_search, v_class, v_from, v_to));
end $$;

-- ===========================================================================
-- Roles
-- ===========================================================================
create or replace function nexora_admin.a_roles_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'security');
  return jsonb_build_object('permissions', to_jsonb(nexora_admin.all_permissions()),
    'teacher_features', '["students_view","students_manage","attendance","rfid","assignments","marks","exams","timetable","notifications","analytics"]'::jsonb,
    'admin_roles', nexora_admin.rows($q$ select r.id, r.name, r.description, r.permissions, r.built_in,
      (select count(*) from nexora_admin.accounts a where a.role_id = r.id)::int as members from nexora_admin.admin_roles r order by r.name $q$),
    'teacher_roles', nexora_admin.rows($q$ select r.id, r.name, r.description, r.features, r.all_classes, r.built_in,
      (select count(*) from nexora_admin.teachers t where t.role_id = r.id)::int as members from nexora_admin.teacher_roles r order by r.name $q$));
end $$;

create or replace function nexora_admin.a_role_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_kind text := p_body ->> 'kind';
  v_name text := nexora_admin.j_text(p_body, 'name', 60, 'Role name', true);
  v_desc text := nexora_admin.j_text(p_body, 'description', 300, 'Description');
  v_items text[];
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Role') end;
begin
  perform nexora_admin.need_primary(p_ctx);
  if length(v_name) < 2 then perform nexora_admin.fail('Enter a role name.'); end if;
  if v_kind = 'admin' then
    v_items := nexora_admin.j_list(p_body, 'permissions', 20, 20, 'permissions');
    if not v_items <@ nexora_admin.all_permissions() then perform nexora_admin.fail('Unknown permission.'); end if;
    if v_id is null then insert into nexora_admin.admin_roles (name, description, permissions) values (v_name, v_desc, v_items) returning id into v_id;
    else update nexora_admin.admin_roles set name = v_name, description = v_desc, permissions = v_items where id = v_id;
      if not found then perform nexora_admin.fail('Role not found.', 'not_found'); end if; end if;
  elsif v_kind = 'teacher' then
    v_items := nexora_admin.j_list(p_body, 'features', 20, 30, 'features');
    if not v_items <@ array['students_view','students_manage','attendance','rfid','assignments','marks','exams','timetable','notifications','analytics'] then
      perform nexora_admin.fail('Unknown feature.');
    end if;
    if 'students_manage' = any (v_items) and not 'students_view' = any (v_items) then v_items := array_append(v_items, 'students_view'); end if;
    if v_id is null then insert into nexora_admin.teacher_roles (name, description, features, all_classes) values (v_name, v_desc, v_items, nexora_admin.j_bool(p_body, 'all_classes')) returning id into v_id;
    else update nexora_admin.teacher_roles set name = v_name, description = v_desc, features = v_items, all_classes = nexora_admin.j_bool(p_body, 'all_classes') where id = v_id;
      if not found then perform nexora_admin.fail('Role not found.', 'not_found'); end if; end if;
  else
    perform nexora_admin.fail('Unknown role type.');
  end if;
  perform nexora_admin.audit(p_ctx, 'role.save', v_kind || '_role', v_id::text, format('Saved %s role %s', v_kind, v_name), jsonb_build_object('items', v_items));
  return jsonb_build_object('ok', true, 'id', v_id);
exception when unique_violation then
  perform nexora_admin.fail(format('A role named %s already exists.', v_name), 'conflict');
  return null;
end $$;

create or replace function nexora_admin.a_role_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Role');
  v_name text;
begin
  perform nexora_admin.need_primary(p_ctx);
  if p_body ->> 'kind' = 'admin' then
    if exists (select 1 from nexora_admin.accounts where role_id = v_id) then perform nexora_admin.fail('Administrators still have this role. Give them another role first.', 'conflict'); end if;
    delete from nexora_admin.admin_roles where id = v_id returning name into v_name;
  else
    -- Teachers with a deleted role keep full access, so ask first.
    if exists (select 1 from nexora_admin.teachers where role_id = v_id) then perform nexora_admin.fail('Teachers still have this role. Give them another role first.', 'conflict'); end if;
    delete from nexora_admin.teacher_roles where id = v_id returning name into v_name;
  end if;
  if v_name is null then perform nexora_admin.fail('Role not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'role.delete', 'role', v_id::text, 'Deleted role ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Administrators, security log, sessions
-- ===========================================================================
create or replace function nexora_admin.a_admins_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'security');
  return jsonb_build_object('roles', nexora_admin.rows('select id, name, permissions from nexora_admin.admin_roles order by name'),
    'admins', nexora_admin.rows($q$ select a.id, a.display_name, a.is_primary, a.role_id, r.name as role,
      case when a.is_primary then to_jsonb(nexora_admin.all_permissions()) else to_jsonb(coalesce(r.permissions, '{}')) end as permissions,
      a.active, a.locked_until > now() as locked, a.locked_until, a.created_at, a.last_login_at, c.display_name as created_by,
      (select count(*) from nexora_admin.sessions s where s.account_id = a.id and s.expires_at > now())::int as sessions
      from nexora_admin.accounts a left join nexora_admin.admin_roles r on r.id = a.role_id left join nexora_admin.accounts c on c.id = a.created_by
      order by a.is_primary desc, a.display_name $q$));
end $$;

create or replace function nexora_admin.a_admin_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'display_name', 80, 'Name', true);
  v_role uuid := nexora_admin.j_uuid(p_body, 'role_id', 'Role');
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Administrator') end;
  v_login text;
  v_secret text;
begin
  perform nexora_admin.need_primary(p_ctx);
  perform nexora_admin.need_step_up(p_ctx);
  if length(v_name) < 2 then perform nexora_admin.fail('Enter the administrator''s name.'); end if;
  if not exists (select 1 from nexora_admin.admin_roles where id = v_role) then perform nexora_admin.fail('Choose a role.'); end if;
  if v_id is not null then
    update nexora_admin.accounts set display_name = v_name, role_id = v_role, updated_at = now() where id = v_id and not is_primary;
    if not found then perform nexora_admin.fail('Administrator not found (the primary administrator cannot be changed here).', 'not_found'); end if;
    perform nexora_admin.audit(p_ctx, 'admin.update', 'admin', v_id::text, 'Updated administrator ' || v_name,
      jsonb_build_object('role', (select name from nexora_admin.admin_roles where id = v_role)));
    return jsonb_build_object('ok', true);
  end if;
  v_login := nexora_admin.generate_code('ADM', 2, 4);
  v_secret := nexora_admin.generate_code('', 4, 4);
  insert into nexora_admin.accounts (display_name, login_code_hash, login_lookup, secret_code_hash, role_id, created_by)
  values (v_name, nexora_admin.hash_code(v_login), nexora_admin.lookup_hash(v_login), nexora_admin.hash_code(v_secret), v_role, (p_ctx ->> 'account_id')::uuid)
  returning id into v_id;
  perform nexora_admin.audit(p_ctx, 'admin.create', 'admin', v_id::text, 'Added administrator ' || v_name,
    jsonb_build_object('role', (select name from nexora_admin.admin_roles where id = v_role)));
  return jsonb_build_object('ok', true, 'id', v_id, 'login_code', v_login, 'secret_code', v_secret);
end $$;

create or replace function nexora_admin.a_admin_active(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Administrator');
  v_active boolean := nexora_admin.j_bool(p_body, 'active');
  v_name text;
begin
  perform nexora_admin.need_primary(p_ctx);
  perform nexora_admin.need_step_up(p_ctx);
  update nexora_admin.accounts set active = v_active, locked_until = case when v_active then null else locked_until end, failed_attempts = 0, updated_at = now()
  where id = v_id and not is_primary returning display_name into v_name;
  if v_name is null then perform nexora_admin.fail('Administrator not found (the primary administrator cannot be deactivated).', 'not_found'); end if;
  if not v_active then delete from nexora_admin.sessions where account_id = v_id; end if;
  perform nexora_admin.audit(p_ctx, case when v_active then 'admin.activate' else 'admin.deactivate' end, 'admin', v_id::text,
    format('%s administrator %s', case when v_active then 'Activated' else 'Deactivated' end, v_name));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_admin_reset_codes(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Administrator');
  v_login text := nexora_admin.generate_code('ADM', 2, 4);
  v_secret text := nexora_admin.generate_code('', 4, 4);
  v_name text;
begin
  perform nexora_admin.need_step_up(p_ctx);
  if not (p_ctx ->> 'is_primary')::boolean and v_id <> (p_ctx ->> 'account_id')::uuid then
    perform nexora_admin.fail('Only the primary administrator can reset another administrator''s codes.', 'forbidden');
  end if;
  update nexora_admin.accounts set login_code_hash = nexora_admin.hash_code(v_login), login_lookup = nexora_admin.lookup_hash(v_login),
    secret_code_hash = nexora_admin.hash_code(v_secret), failed_attempts = 0, locked_until = null, updated_at = now()
  where id = v_id returning display_name into v_name;
  if v_name is null then perform nexora_admin.fail('Administrator not found.', 'not_found'); end if;
  delete from nexora_admin.sessions where account_id = v_id;
  perform nexora_admin.audit(p_ctx, 'admin.reset_codes', 'admin', v_id::text, format('New login and secret codes for %s; their sessions were ended', v_name));
  return jsonb_build_object('ok', true, 'login_code', v_login, 'secret_code', v_secret, 'signed_out', v_id = (p_ctx ->> 'account_id')::uuid);
end $$;

create or replace function nexora_admin.a_admin_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Administrator');
  v_name text;
begin
  perform nexora_admin.need_primary(p_ctx);
  perform nexora_admin.need_step_up(p_ctx);
  delete from nexora_admin.accounts where id = v_id and not is_primary returning display_name into v_name;
  if v_name is null then perform nexora_admin.fail('Administrator not found (the primary administrator cannot be removed).', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'admin.delete', 'admin', v_id::text, 'Removed administrator ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_security_log(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'security');
  return jsonb_build_object('events', nexora_admin.rows($q$
    select e.id, e.kind, e.detail, e.created_at, a.display_name from nexora_admin.security_events e
    left join nexora_admin.accounts a on a.id = e.account_id
    where $1 = '' or e.kind = $1 or ($1 = 'failed' and e.kind like 'failed%') order by e.created_at desc limit 500 $q$, coalesce(nexora_admin.j_text(p_body, 'kind', 40, 'Filter'), '')));
end $$;

create or replace function nexora_admin.a_audit_log(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'security');
  return jsonb_build_object('entries', nexora_admin.rows($q$
    select id, actor_name, action, target_type, target_id, summary, details, created_at from nexora_admin.audit_log
    where $1 = '' or summary ilike '%' || $1 || '%' or action ilike '%' || $1 || '%' or coalesce(actor_name, '') ilike '%' || $1 || '%'
    order by created_at desc limit 500 $q$, coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '')));
end $$;

create or replace function nexora_admin.a_sessions_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'security');
  return jsonb_build_object('current', p_ctx ->> 'session_id',
    'sessions', nexora_admin.rows($q$ select s.id, a.display_name, s.created_at, s.last_seen_at, s.expires_at
      from nexora_admin.sessions s join nexora_admin.accounts a on a.id = s.account_id where s.expires_at > now() order by s.last_seen_at desc $q$),
    'portal_sessions', (select jsonb_build_object(
      'students', count(*) filter (where u.raw_app_meta_data ->> 'role' = 'student'),
      'teachers', count(*) filter (where u.raw_app_meta_data ->> 'role' in ('teacher', 'school_admin') or lower(u.email) = 'teacher@auraway.app'))
      from auth.nexora_sessions n join auth.users u on u.id = n.user_id where n.expires_at > now()));
end $$;

create or replace function nexora_admin.a_session_revoke(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_scope text := p_body ->> 'scope';
  v_n int;
  v_id uuid;
  v_name text;
begin
  perform nexora_admin.need(p_ctx, 'security');
  if v_scope in ('teachers', 'students') then
    perform nexora_admin.need_step_up(p_ctx);
    delete from auth.nexora_sessions n using auth.users u where u.id = n.user_id and case when v_scope = 'students'
      then u.raw_app_meta_data ->> 'role' = 'student'
      else (u.raw_app_meta_data ->> 'role' in ('teacher', 'school_admin') or lower(u.email) = 'teacher@auraway.app') end;
    get diagnostics v_n = row_count;
    perform nexora_admin.audit(p_ctx, 'sessions.revoke', 'sessions', v_scope, format('Signed out all %s (%s sessions)', v_scope, v_n));
    return jsonb_build_object('ok', true, 'removed', v_n);
  end if;
  v_id := nexora_admin.j_uuid(p_body, 'id', 'Session');
  delete from nexora_admin.sessions s using nexora_admin.accounts a where s.id = v_id and a.id = s.account_id
    and ((p_ctx ->> 'is_primary')::boolean or s.account_id = (p_ctx ->> 'account_id')::uuid) returning a.display_name into v_name;
  if v_name is null then perform nexora_admin.fail('Session not found, or it belongs to another administrator.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'session.revoke', 'session', v_id::text, 'Ended an Admin Hub session of ' || v_name);
  return jsonb_build_object('ok', true, 'signed_out', v_id = (p_ctx ->> 'session_id')::uuid);
end $$;

-- ===========================================================================
-- Settings, classes, backup
-- ===========================================================================
create or replace function nexora_admin.a_settings_get(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'settings');
  return (select coalesce(jsonb_object_agg(key, value), '{}') from nexora_admin.settings where key in ('school', 'academic_year', 'portal', 'security'))
    || jsonb_build_object('attendance', (select jsonb_build_object('late_after', to_char(late_after, 'HH24:MI'), 'leaderboard_for_students', leaderboard_for_students)
                                          from public.attendance_settings limit 1));
end $$;

create or replace function nexora_admin.a_settings_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_key text := p_body ->> 'key';
  v jsonb := coalesce(p_body -> 'value', '{}');
  v_value jsonb;
  v_website text;
  v_start date;
  v_end date;
  v_late text;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if v_key = 'attendance' then
    v_late := v ->> 'late_after';
    if v_late is null or v_late !~ '^([01]\d|2[0-3]):[0-5]\d$' then perform nexora_admin.fail('Late after must be a time like 08:15.'); end if;
    update public.attendance_settings set late_after = v_late::time, leaderboard_for_students = coalesce((v ->> 'leaderboard_for_students')::boolean, true);
    perform nexora_admin.audit(p_ctx, 'settings.attendance', 'settings', 'attendance', 'Late after ' || v_late);
    return jsonb_build_object('ok', true);
  elsif v_key = 'school' then
    v_website := nexora_admin.j_text(v, 'website', 200, 'Website');
    if v_website is not null and v_website !~ '^https://' then perform nexora_admin.fail('The website must start with https://'); end if;
    v_value := jsonb_build_object('name', coalesce(nexora_admin.j_text(v, 'name', 120, 'School name'), ''), 'address', coalesce(nexora_admin.j_text(v, 'address', 300, 'Address'), ''),
      'phone', coalesce(nexora_admin.j_phone(v, 'phone', 'School phone'), ''), 'email', coalesce(nexora_admin.j_email(v, 'email', 'School e-mail'), ''), 'website', coalesce(v_website, ''));
  elsif v_key = 'academic_year' then
    v_start := nexora_admin.j_date(v, 'starts_on', 'Start date');
    v_end := nexora_admin.j_date(v, 'ends_on', 'End date');
    if v_start is not null and v_end is not null and v_end <= v_start then perform nexora_admin.fail('The academic year must end after it starts.'); end if;
    v_value := jsonb_build_object('name', coalesce(nexora_admin.j_text(v, 'name', 40, 'Academic year'), ''), 'starts_on', v_start, 'ends_on', v_end);
  elsif v_key = 'portal' then
    v_value := jsonb_build_object('parent_code_access', nexora_admin.j_bool(v, 'parent_code_access'), 'parent_show_attendance', nexora_admin.j_bool(v, 'parent_show_attendance'),
      'parent_show_homework', nexora_admin.j_bool(v, 'parent_show_homework'), 'parent_show_timetable', nexora_admin.j_bool(v, 'parent_show_timetable'),
      'parent_show_teacher_notes', nexora_admin.j_bool(v, 'parent_show_teacher_notes'));
  elsif v_key = 'security' then
    perform nexora_admin.need_step_up(p_ctx);
    if (v ->> 'session_idle_minutes') !~ '^\d+$' or (v ->> 'session_idle_minutes')::int not between 5 and 240 then perform nexora_admin.fail('Idle timeout must be a whole number from 5 to 240.'); end if;
    if (v ->> 'session_max_hours') !~ '^\d+$' or (v ->> 'session_max_hours')::int not between 1 and 24 then perform nexora_admin.fail('Session length must be a whole number from 1 to 24.'); end if;
    if (v ->> 'lockout_threshold') !~ '^\d+$' or (v ->> 'lockout_threshold')::int not between 3 and 20 then perform nexora_admin.fail('Lockout threshold must be a whole number from 3 to 20.'); end if;
    if (v ->> 'lockout_minutes') !~ '^\d+$' or (v ->> 'lockout_minutes')::int not between 5 and 1440 then perform nexora_admin.fail('Lockout duration must be a whole number from 5 to 1440.'); end if;
    if (v ->> 'step_up_minutes') !~ '^\d+$' or (v ->> 'step_up_minutes')::int not between 1 and 30 then perform nexora_admin.fail('Confirmation window must be a whole number from 1 to 30.'); end if;
    v_value := jsonb_build_object('session_idle_minutes', (v ->> 'session_idle_minutes')::int, 'session_max_hours', (v ->> 'session_max_hours')::int,
      'lockout_threshold', (v ->> 'lockout_threshold')::int, 'lockout_minutes', (v ->> 'lockout_minutes')::int, 'step_up_minutes', (v ->> 'step_up_minutes')::int);
  else
    perform nexora_admin.fail('Unknown setting.');
  end if;
  insert into nexora_admin.settings (key, value, updated_at, updated_by) values (v_key, v_value, now(), (p_ctx ->> 'account_id')::uuid)
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by;
  perform nexora_admin.audit(p_ctx, 'settings.' || v_key, 'settings', v_key, format('Changed %s settings', replace(v_key, '_', ' ')), v_value);
  return jsonb_build_object('ok', true, 'value', v_value);
end $$;

create or replace function nexora_admin.a_school_code_change(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare v_code text := upper(btrim(coalesce(p_body ->> 'school_code', '')));
begin
  perform nexora_admin.need_primary(p_ctx);
  perform nexora_admin.need_step_up(p_ctx);
  if v_code !~ '^[A-Z0-9-]{8,60}$' then perform nexora_admin.fail('The school code must be 8 to 60 letters, digits or hyphens.'); end if;
  update nexora_admin.settings set value = jsonb_build_object('hash', nexora_admin.hash_code(v_code)), updated_at = now(), updated_by = (p_ctx ->> 'account_id')::uuid
  where key = 'school_code';
  perform nexora_admin.audit(p_ctx, 'settings.school_code', 'settings', 'school_code', 'Changed the school access code');
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_classes_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'settings');
  return jsonb_build_object(
    'classes', nexora_admin.rows($q$ select coalesce(c.name, s.class_name) as name, c.grade, c.division, c.class_teacher_id, t.full_name as class_teacher,
      count(s.id)::int as students, c.name is not null as managed
      from nexora_admin.classes c full join public.students s on s.class_name = c.name left join nexora_admin.teachers t on t.id = c.class_teacher_id
      group by 1, 2, 3, 4, 5, 7 order by 1 $q$),
    'teachers', nexora_admin.rows('select id, full_name from nexora_admin.teachers where active order by full_name'));
end $$;

create or replace function nexora_admin.a_class_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'name', 60, 'Class name', true);
  v_from text := nexora_admin.j_text(p_body, 'rename_from', 60, 'Class');
  v_teacher uuid := case when coalesce(p_body ->> 'class_teacher_id', '') <> '' then nexora_admin.j_uuid(p_body, 'class_teacher_id', 'Class teacher') end;
  v_moved int;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if v_from is not null and v_from <> v_name then
    perform nexora_admin.need_step_up(p_ctx);
    if exists (select 1 from public.students where class_name = v_name) or exists (select 1 from nexora_admin.classes where name = v_name) then
      perform nexora_admin.fail(format('Class %s already exists.', v_name), 'conflict');
    end if;
    update public.students set class_name = v_name where class_name = v_from;
    get diagnostics v_moved = row_count;
    update public.assignments set target_code = 'CLASS:' || v_name where target_code = 'CLASS:' || v_from;
    update public.announcements set class_name = v_name where class_name = v_from;
    update public.school_resources set class_name = v_name where class_name = v_from;
    update nexora_admin.teachers set classes = array_replace(classes, v_from, v_name);
    delete from nexora_admin.classes where name = v_from;
    perform nexora_admin.audit(p_ctx, 'class.rename', 'class', v_name, format('Renamed class %s to %s (%s students moved)', v_from, v_name, v_moved));
  end if;
  insert into nexora_admin.classes (name, grade, division, class_teacher_id)
  values (v_name, nexora_admin.j_text(p_body, 'grade', 20, 'Grade'), nexora_admin.j_text(p_body, 'division', 20, 'Division'), v_teacher)
  on conflict (name) do update set grade = excluded.grade, division = excluded.division, class_teacher_id = excluded.class_teacher_id;
  perform nexora_admin.audit(p_ctx, 'class.save', 'class', v_name, 'Saved class ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_class_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'name', 60, 'Class', true);
  v_n int;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  select count(*) into v_n from public.students where class_name = v_name;
  if v_n > 0 then perform nexora_admin.fail(format('%s student%s still in %s. Move them first.', v_n, case when v_n > 1 then 's are' else ' is' end, v_name), 'conflict'); end if;
  delete from nexora_admin.classes where name = v_name;
  perform nexora_admin.audit(p_ctx, 'class.delete', 'class', v_name, 'Removed class ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_export_backup(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  perform nexora_admin.need_step_up(p_ctx);
  v := jsonb_build_object('generated_at', now(), 'format', 'nexora-backup-1',
    'students', nexora_admin.rows('select id, student_code, student_name, class_name, grade, division, guardian_name, guardian_phone, guardian_email, study_hours, attendance_pct, created_at from public.students order by id'),
    'attendance_records', nexora_admin.rows('select student_code, attendance_date, status, is_late, source, scanned_at, device_id, created_at from public.attendance_records order by attendance_date, student_code'),
    'student_rfid_cards', nexora_admin.rows('select student_id, card_uid, active, created_at from public.student_rfid_cards order by id'),
    'assignments', nexora_admin.rows('select id, title, subject, due_date, target_code, created_at from public.assignments order by id'),
    'student_updates', nexora_admin.rows('select assignment_id, student_code, status, updated_at from public.student_updates order by id'),
    'student_marks', nexora_admin.rows('select student_id, exam_name, subject, marks_obtained, marks_total, assessed_on, teacher_note from public.student_marks'),
    'timetable', nexora_admin.rows('select day_of_week, period_type, title, start_time, end_time, room, note from public.pulse_timetable'),
    'announcements', nexora_admin.rows('select title, body, audience, class_name, pinned, published, publish_at, expires_at, created_at from public.announcements order by id'),
    'resources', nexora_admin.rows('select title, description, kind, body, url, file_name, folder, audience, class_name, published from public.school_resources order by id'),
    'teachers', nexora_admin.rows('select t.full_name, t.email, t.phone, t.login_code, r.name as role, t.subjects, t.classes, t.active, t.created_at from nexora_admin.teachers t left join nexora_admin.teacher_roles r on r.id = t.role_id order by t.full_name'),
    'parents', nexora_admin.rows('select p.id, p.full_name, p.phone, p.email, p.address, p.notes, p.active, array_agg(pc.student_id) filter (where pc.student_id is not null) as student_ids from nexora_admin.parents p left join nexora_admin.parent_children pc on pc.parent_id = p.id group by p.id order by p.id'),
    'classes', nexora_admin.rows('select name, grade, division from nexora_admin.classes order by name'),
    'admin_roles', nexora_admin.rows('select name, description, permissions from nexora_admin.admin_roles order by name'),
    'teacher_roles', nexora_admin.rows('select name, description, features, all_classes from nexora_admin.teacher_roles order by name'),
    'settings', (select coalesce(jsonb_object_agg(key, value), '{}') from nexora_admin.settings where key in ('school', 'academic_year', 'portal', 'security')));
  perform nexora_admin.audit(p_ctx, 'backup.export', 'backup', null, 'Downloaded a data backup');
  return v;
end $$;

-- ===========================================================================
-- Entry point
-- ===========================================================================
create or replace function public.nexora_admin_api(p_action text, p_token text default null, p_body jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_body jsonb := case when jsonb_typeof(p_body) = 'object' then p_body else '{}'::jsonb end;
  v_ctx jsonb;
  v_fn text;
  v_result jsonb;
  v_hint text;
begin
  -- Sign-in steps need no session.
  if p_action = 'auth-school' then return nexora_admin.auth_school(v_body); end if;
  if p_action = 'auth-login' then return nexora_admin.auth_login(v_body); end if;
  if p_action = 'auth-secret' then return nexora_admin.auth_secret(v_body); end if;

  v_fn := 'a_' || replace(coalesce(p_action, ''), '-', '_');
  if coalesce(p_action, '') !~ '^[a-z][a-z-]{1,39}$'
     or (p_action not in ('session', 'logout', 'step-up')
         and not exists (select 1 from pg_proc where pronamespace = 'nexora_admin'::regnamespace and proname = v_fn)) then
    return nexora_admin.err('Not found.', 'not_found');
  end if;

  v_ctx := nexora_admin.authenticate(p_token);
  if v_ctx ? 'error' then return v_ctx; end if;

  if p_action = 'session' then
    return jsonb_build_object('admin', nexora_admin.account_json((v_ctx ->> 'account_id')::uuid),
      'school_name', coalesce((select value ->> 'name' from nexora_admin.settings where key = 'school'), ''),
      'idle_minutes', (v_ctx #>> '{limits,idle}')::int, 'step_up_minutes', (v_ctx #>> '{limits,step_up}')::int);
  end if;
  if p_action = 'logout' then
    delete from nexora_admin.sessions where id = (v_ctx ->> 'session_id')::uuid;
    perform nexora_admin.event('sign_out', (v_ctx ->> 'account_id')::uuid);
    return jsonb_build_object('ok', true);
  end if;
  if p_action = 'step-up' then return nexora_admin.step_up(v_ctx, v_body); end if;

  -- The action runs in a sub-transaction: a refusal undoes all of its changes.
  begin
    execute format('select nexora_admin.%I($1, $2)', v_fn) into v_result using v_ctx, v_body;
    return v_result;
  exception when others then
    get stacked diagnostics v_hint = pg_exception_hint;
    if sqlstate = 'P0001' then return nexora_admin.err(sqlerrm, coalesce(nullif(v_hint, ''), 'invalid_input')); end if;
    if sqlstate = '23505' then return nexora_admin.err('That already exists (it must be unique).', 'conflict'); end if;
    if sqlstate in ('23503', '23514') then return nexora_admin.err('That change is not allowed by the school''s records.', 'invalid_input'); end if;
    raise warning 'nexora_admin_api % failed: % %', p_action, sqlstate, sqlerrm;
    return nexora_admin.err('The request could not be completed. Please try again.', 'internal_error');
  end;
end $$;

revoke all on function public.nexora_admin_api(text, text, jsonb) from public;
grant execute on function public.nexora_admin_api(text, text, jsonb) to anon, authenticated;

-- ===========================================================================
-- For the portals (all callable through /api/rpc on the existing server)
-- ===========================================================================
-- Announcements, notes, links and file names for the caller: a signed-in
-- student or teacher (row-level security rules), or a parent by student code.
-- For parents it also returns the school's switches and logs the visit.
create or replace function public.nexora_school_content(p_student_code text default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_code text := upper(btrim(coalesce(p_student_code, '')));
  v_class text;
  v_portal jsonb := coalesce((select value from nexora_admin.settings where key = 'portal'), '{}');
begin
  if v_code = '' then
    -- Signed-in portal user: reuse the read policies.
    if auth.uid() is null then return jsonb_build_object('announcements', '[]'::jsonb, 'resources', '[]'::jsonb); end if;
    return jsonb_build_object(
      'announcements', coalesce((select jsonb_agg(a order by a.pinned desc, a.publish_at desc) from (
        select id, title, body, pinned, publish_at from public.announcements
        where published and publish_at <= now() and (expires_at is null or expires_at > now()) and public.nexora_content_visible(audience, class_name)
        order by pinned desc, publish_at desc limit 30) a), '[]'),
      'resources', coalesce((select jsonb_agg(r order by r.folder nulls first, r.title) from (
        select id, title, description, kind, body, url, file_name, size_bytes, folder from public.school_resources
        where published and public.nexora_content_visible(audience, class_name) limit 100) r), '[]'));
  end if;
  if v_code !~ '^[A-Z0-9-]{4,40}$' then return jsonb_build_object('error', 'Unknown student code.'); end if;
  select class_name into v_class from public.students where student_code = v_code;
  insert into nexora_admin.parent_access_log (student_code, success) values (v_code, v_class is not null);
  if v_class is null then return jsonb_build_object('error', 'Unknown student code.'); end if;
  return jsonb_build_object(
    'closed', (v_portal ->> 'parent_code_access')::boolean is false,
    'hidden', to_jsonb(array(select x from unnest(array['attendance', 'homework', 'timetable', 'teacher_notes']) x
                             where (v_portal ->> ('parent_show_' || x))::boolean is false)),
    'announcements', coalesce((select jsonb_agg(a) from (
      select id, title, body, pinned, publish_at from public.announcements
      where published and publish_at <= now() and (expires_at is null or expires_at > now()) and 'parents' = any (audience) and (class_name is null or class_name = v_class)
      order by pinned desc, publish_at desc limit 30) a), '[]'),
    'resources', coalesce((select jsonb_agg(r) from (
      select id, title, description, kind, body, url, file_name, size_bytes, folder from public.school_resources
      where published and 'parents' = any (audience) and (class_name is null or class_name = v_class)
      order by folder nulls first, title limit 100) r), '[]'));
end $$;

-- A published file, for a student or teacher it is addressed to, or a parent
-- (by student code) when it is addressed to parents of that class.
create or replace function public.nexora_resource_file(p_id bigint, p_student_code text default null)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_code text := upper(btrim(coalesce(p_student_code, '')));
  v_ok boolean;
begin
  if v_code = '' then
    select public.nexora_content_visible(r.audience, r.class_name) into v_ok from public.school_resources r where r.id = p_id and r.published;
  else
    select true into v_ok from public.school_resources r join public.students s on s.student_code = v_code
    where r.id = p_id and r.published and 'parents' = any (r.audience) and (r.class_name is null or r.class_name = s.class_name)
      and coalesce((select (value ->> 'parent_code_access')::boolean from nexora_admin.settings where key = 'portal'), true);
  end if;
  if not coalesce(v_ok, false) then return jsonb_build_object('error', 'This file is not available to you.'); end if;
  return (select jsonb_build_object('file_name', r.file_name, 'mime_type', r.mime_type, 'data', encode(f.data, 'base64'))
          from public.school_resources r join nexora_admin.resource_files f on f.resource_id = r.id where r.id = p_id);
end $$;

revoke all on function public.nexora_school_content(text), public.nexora_resource_file(bigint, text) from public;
grant execute on function public.nexora_school_content(text), public.nexora_resource_file(bigint, text) to anon, authenticated;
revoke all on all functions in schema nexora_admin from public;

commit;

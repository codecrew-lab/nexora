-- NEXORA Principal Hub, part 2: actions and the entry point.
-- See 20261206120000_principal_hub_schema.sql. Each action is
-- nexora_admin.a_<name>(ctx, body) → jsonb; it checks its permission, validates
-- its input, makes its change in one transaction and writes the audit trail.
-- Actions defined in earlier migrations that still fit are kept as they are.

begin;

-- ===========================================================================
-- Shared helpers
-- ===========================================================================
create or replace function nexora_admin.known_classes()
returns text[] language sql stable as $$
  select coalesce(array_agg(name order by name), '{}') from (
    select name from nexora_admin.classes
    union select distinct class_name from public.students where archived_at is null) c;
$$;

-- Classes from the body; every one must be a class the school has.
create or replace function nexora_admin.j_classes(p_body jsonb, p_key text, p_max integer default 60)
returns text[] language plpgsql stable as $$
declare
  v text[] := nexora_admin.j_list(p_body, p_key, p_max, 60, 'classes');
  v_known text[] := nexora_admin.known_classes();
  v_bad text;
begin
  select x into v_bad from unnest(v) x where not x = any (v_known) limit 1;
  if v_bad is not null then perform nexora_admin.fail(format('Class %s does not exist. Add it under Academics → Classes first.', v_bad)); end if;
  return v;
end $$;

-- Subjects from the body; new names join the school's subject list.
create or replace function nexora_admin.j_subjects(p_body jsonb, p_key text, p_max integer default 20)
returns text[] language plpgsql as $$
declare v text[] := nexora_admin.j_list(p_body, p_key, p_max, 80, 'subjects');
begin
  insert into nexora_admin.subjects (name) select x from unnest(v) x on conflict (name) do nothing;
  return v;
end $$;

create or replace function nexora_admin.j_numeric(p_body jsonb, p_key text, p_label text, p_required boolean default true)
returns numeric language plpgsql stable as $$
declare v text := nullif(btrim(coalesce(p_body ->> p_key, '')), '');
begin
  if v is null then
    if p_required then perform nexora_admin.fail(p_label || ' is required.'); end if;
    return null;
  end if;
  if v !~ '^\d{1,4}(\.\d{1,2})?$' then perform nexora_admin.fail(p_label || ' must be a number with at most two decimals.'); end if;
  return v::numeric;
end $$;

create or replace function nexora_admin.j_reason(p_body jsonb)
returns text language plpgsql stable as $$
declare v text := nexora_admin.j_text(p_body, 'reason', 300, 'Reason', true);
begin
  if length(v) < 3 then perform nexora_admin.fail('Give a reason (at least 3 characters).'); end if;
  return v;
end $$;

-- Before/after of the fields that changed.
create or replace function nexora_admin.diff(p_before jsonb, p_after jsonb)
returns jsonb language sql immutable as $$
  select coalesce(jsonb_object_agg(n.key, jsonb_build_object('from', o.value, 'to', n.value)), '{}')
  from jsonb_each(p_after) n left join jsonb_each(p_before) o on o.key = n.key
  where o.value is distinct from n.value;
$$;

create or replace function nexora_admin.plural(p_n bigint, p_one text, p_many text)
returns text language sql immutable as $$ select p_n || ' ' || case when p_n = 1 then p_one else p_many end $$;

-- ===========================================================================
-- Dashboard
-- ===========================================================================
create or replace function nexora_admin.a_dashboard(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_today date := nexora_admin.school_today();
  v_students int := (select count(*) from public.students where archived_at is null);
  v_counts jsonb;
  v_day jsonb;
  v_alerts jsonb := '[]';
  v_n integer;
  v_text text;
begin
  select jsonb_build_object(
    'students', v_students,
    'archived_students', (select count(*) from public.students where archived_at is not null),
    'teachers', (select count(*) from nexora_admin.teachers),
    'teachers_active', (select count(*) from nexora_admin.teachers where status = 'active'),
    'teachers_suspended', (select count(*) from nexora_admin.teachers where status = 'suspended'),
    'parents', (select count(*) from nexora_admin.parents where active),
    'classes', (select count(distinct class_name) from public.students where archived_at is null),
    'upcoming_exams', (select count(*) from public.nexora_exams where status = 'published' and starts_at >= now() and starts_at < now() + interval '30 days'),
    'pending_requests', (select count(*) from nexora_admin.parent_messages where status <> 'resolved'),
    'live_announcements', (select count(*) from public.announcements where published and publish_at <= now() and (expires_at is null or expires_at > now())),
    'devices', (select count(*) from public.rfid_devices),
    'devices_online', (select count(*) from public.rfid_devices where last_seen_at > now() - interval '10 minutes'))
  into v_counts;

  select jsonb_build_object('date', v_today,
    'present', count(*) filter (where r.status = 'Present'), 'late', count(*) filter (where r.status = 'Present' and r.is_late),
    'absent', count(*) filter (where r.status = 'Absent'), 'leave', count(*) filter (where r.status = 'Leave'),
    'rfid', count(*) filter (where r.source = 'rfid'))
  into v_day
  from public.attendance_records r join public.students s on s.student_code = r.student_code and s.archived_at is null
  where r.attendance_date = v_today;
  v_day := v_day || jsonb_build_object(
    'students', v_students,
    'unmarked', greatest(0, v_students - (v_day ->> 'present')::int - (v_day ->> 'absent')::int - (v_day ->> 'leave')::int),
    'rate', case when v_students > 0 then round(100.0 * (v_day ->> 'present')::int / v_students, 1) end);

  -- Alerts, most urgent first. Each names the section that deals with it.
  select string_agg(device_id, ', ' order by device_id), count(*) into v_text, v_n from public.rfid_devices where last_seen_at < now() - interval '10 minutes';
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'bad', 'view', 'rfid', 'text', format('%s offline: %s', nexora_admin.plural(v_n, 'RFID reader is', 'RFID readers are'), v_text)); end if;
  select count(*) into v_n from nexora_admin.security_events where kind like 'failed%' and created_at > now() - interval '24 hours';
  if v_n >= 5 then v_alerts := v_alerts || jsonb_build_object('tone', 'bad', 'view', 'audit', 'text', format('%s failed Principal Hub sign-in attempts in the last 24 hours.', v_n)); end if;
  select count(*) into v_n from nexora_admin.timetable_conflicts();
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'bad', 'view', 'timetable', 'text', format('%s in the timetable.', nexora_admin.plural(v_n, 'scheduling conflict', 'scheduling conflicts'))); end if;
  select count(distinct card_uid) into v_n from public.rfid_scan_events where result = 'unregistered_card' and attendance_date = v_today;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'rfid', 'text', format('%s tapped today.', nexora_admin.plural(v_n, 'unregistered card was', 'unregistered cards were'))); end if;
  select count(*) into v_n from nexora_admin.parent_messages where status = 'open';
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'parents', 'text', format('%s waiting for a reply.', nexora_admin.plural(v_n, 'parent request is', 'parent requests are'))); end if;
  select count(*) into v_n from (
    select r.student_code from public.attendance_records r join public.students s on s.student_code = r.student_code and s.archived_at is null
    where r.status = 'Absent' and r.attendance_date > v_today - 30 group by r.student_code having count(*) >= 3) x;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'attendance', 'text', format('%s absent 3 or more times in the last 30 days.', nexora_admin.plural(v_n, 'student was', 'students were'))); end if;
  select count(*) into v_n from public.nexora_exams where results_status = 'pending' and status = 'published' and starts_at < now() - interval '1 day';
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'exams', 'text', format('%s held for review.', nexora_admin.plural(v_n, 'finished exam has results', 'finished exams have results'))); end if;
  select count(*) into v_n from public.students where auth_user_id is null and archived_at is null;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'students', 'text', format('%s no portal login yet.', nexora_admin.plural(v_n, 'student has', 'students have'))); end if;
  select count(*) into v_n from public.students s where s.archived_at is null and not exists (select 1 from public.student_rfid_cards c where c.student_id = s.id and c.active);
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'rfid', 'text', format('%s no active RFID card.', nexora_admin.plural(v_n, 'student has', 'students have'))); end if;
  if coalesce((select value ->> 'name' from nexora_admin.settings where key = 'school'), '') = '' then
    v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'settings', 'text', 'Add the school name under Settings.');
  end if;

  return jsonb_build_object('counts', v_counts, 'today', v_day, 'alerts', v_alerts,
    'hourly', nexora_admin.rows($q$
      select extract(hour from r.scanned_at at time zone 'Asia/Kolkata')::int as hour, count(*)::int as taps,
             count(*) filter (where r.is_late)::int as late
      from public.attendance_records r where r.attendance_date = $1::date and r.source = 'rfid' and r.scanned_at is not null
      group by 1 order by 1 $q$, v_today::text),
    'week', nexora_admin.rows($q$
      select d::date::text as date,
             count(r.id) filter (where r.status = 'Present')::int as present,
             count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late,
             count(r.id) filter (where r.status = 'Absent')::int as absent,
             count(r.id) filter (where r.status = 'Leave')::int as leave
      from generate_series($1::date - 6, $1::date, interval '1 day') d
      left join public.attendance_records r on r.attendance_date = d::date group by d order by d $q$, v_today::text),
    'weeks', nexora_admin.rows($q$
      select to_char(w, 'YYYY-MM-DD') as week,
             round(100.0 * count(r.id) filter (where r.status = 'Present') / nullif(count(r.id), 0), 1) as rate,
             count(distinct r.attendance_date)::int as days
      from generate_series(date_trunc('week', $1::date) - interval '7 weeks', date_trunc('week', $1::date), interval '1 week') w
      left join public.attendance_records r on r.attendance_date >= w::date and r.attendance_date < (w + interval '1 week')::date
      group by w order by w $q$, v_today::text),
    'by_class', nexora_admin.rows($q$
      select s.class_name, count(*)::int as students,
             count(r.id) filter (where r.status = 'Present')::int as present,
             count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late,
             count(r.id) filter (where r.status = 'Absent')::int as absent,
             count(r.id) filter (where r.status = 'Leave')::int as leave
      from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date = $1::date
      where s.archived_at is null group by s.class_name order by s.class_name $q$, v_today::text),
    'subjects', nexora_admin.rows($q$
      select m.subject, round(avg(100.0 * m.marks_obtained / m.marks_total), 1) as average, count(*)::int as marks
      from public.student_marks m where m.assessed_on > $1::date - 180
      group by m.subject order by m.subject limit 12 $q$, v_today::text),
    'exams', nexora_admin.rows($q$
      select id, title, subject, starts_at, class_names from public.nexora_exams
      where status = 'published' and starts_at >= now() order by starts_at limit 5 $q$),
    'activity', nexora_admin.rows('select actor_name, action, summary, created_at from nexora_admin.audit_log order by created_at desc limit 10'),
    'scans', nexora_admin.rows($q$ select e.scanned_at, e.result, e.device_id, s.student_name, s.class_name from public.rfid_scan_events e
      left join public.students s on s.id = e.student_id order by e.scanned_at desc limit 8 $q$),
    'devices', nexora_admin.rows($q$ select device_id, last_seen_at, last_seen_at > now() - interval '10 minutes' as online, queued_scans
      from public.rfid_devices order by device_id $q$),
    'announcements', nexora_admin.rows('select id, title, audience, published, publish_at, pinned from public.announcements order by created_at desc limit 5'));
end $$;

-- Lists every form needs: classes, subjects, teachers, academic years.
create or replace function nexora_admin.a_lookups(p_ctx jsonb, p_body jsonb)
returns jsonb language sql as $$
  select jsonb_build_object(
    'classes', to_jsonb(nexora_admin.known_classes()),
    'subjects', coalesce((select jsonb_agg(name order by name) from nexora_admin.subjects), '[]'),
    'teachers', nexora_admin.rows('select id, full_name, teacher_code, subjects, classes, status from nexora_admin.teachers order by full_name'),
    'years', nexora_admin.rows('select id, name, starts_on, ends_on, is_current from nexora_admin.academic_years order by starts_on desc nulls last, name desc'),
    'school', coalesce((select value from nexora_admin.settings where key = 'school'), '{}'));
$$;

-- ===========================================================================
-- Teachers
-- ===========================================================================
create or replace function nexora_admin.a_teachers_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  return jsonb_build_object('teachers', nexora_admin.rows($q$
    select t.id, t.teacher_code, t.full_name, t.email, t.phone, t.login_code, t.access_code, t.subjects, t.classes, t.responsibilities,
           t.status, t.status_reason, t.created_at, t.updated_at, t.credentials_reset_at, u.last_sign_in_at,
           (select count(*) from auth.nexora_sessions n where n.user_id = t.auth_user_id and n.expires_at > now())::int as sessions,
           (select count(*) from public.students s where s.archived_at is null and s.class_name = any (t.classes))::int as students,
           (select count(*) from public.attendance_records a where a.marked_by = t.auth_user_id)::int as attendance_marked,
           (select count(*) from public.assignments a where a.created_by = t.auth_user_id)::int as assignments,
           (select count(*) from public.student_marks m where m.created_by = t.auth_user_id)::int as marks
    from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id
    where ($1 = '' or t.full_name ilike '%' || $1 || '%' or t.teacher_code ilike '%' || $1 || '%' or t.login_code ilike '%' || $1 || '%'
           or coalesce(t.email, '') ilike '%' || $1 || '%' or coalesce(t.phone, '') ilike '%' || $1 || '%')
      and ($2 = '' or t.status = $2)
      and ($3 = '' or $3 = any (t.subjects))
      and ($4 = '' or $4 = any (t.classes))
    order by (t.status = 'active') desc, t.full_name $q$,
    coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), ''), coalesce(nexora_admin.j_text(p_body, 'status', 20, 'Status'), ''),
    coalesce(nexora_admin.j_text(p_body, 'subject', 80, 'Subject'), ''), coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '')));
end $$;

create or replace function nexora_admin.a_teacher_get(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v nexora_admin.teachers;
  v_teacher jsonb;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  select * into v from nexora_admin.teachers where id = v_id;
  if v.id is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  select to_jsonb(q) into v_teacher from (
    select t.id, t.teacher_code, t.full_name, t.email, t.phone, t.login_code, t.access_code, t.subjects, t.classes, t.responsibilities,
           t.status, t.status_reason, t.created_at, t.updated_at, t.credentials_reset_at, u.last_sign_in_at,
           (select count(*) from auth.nexora_sessions n where n.user_id = t.auth_user_id and n.expires_at > now())::int as sessions
    from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id where t.id = v_id) q;
  return jsonb_build_object('teacher', v_teacher,
    'students', nexora_admin.rows($q$
      select s.id, s.student_code, s.student_name, s.class_name from public.students s
      where s.archived_at is null and s.class_name = any ($1::text[]) order by s.class_name, s.student_name limit 1000 $q$, v.classes::text),
    'periods', nexora_admin.rows($q$
      select id, day_of_week, start_time, end_time, title, subject, class_name, room, published from public.pulse_timetable
      where teacher_id = $1::uuid order by array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], day_of_week), start_time $q$, v_id::text),
    'sign_ins', nexora_admin.rows('select created_at, success, reason, ip from nexora_admin.teacher_sign_ins where teacher_id = $1::uuid order by created_at desc limit 60', v_id::text),
    'days_signed_in', (select count(distinct (created_at at time zone 'Asia/Kolkata')::date) from nexora_admin.teacher_sign_ins
                       where teacher_id = v_id and success and created_at > now() - interval '30 days'),
    'activity', jsonb_build_object(
      'attendance_marked_30d', (select count(*) from public.attendance_records a where a.marked_by = v.auth_user_id and a.created_at > now() - interval '30 days'),
      'assignments_30d', (select count(*) from public.assignments a where a.created_by = v.auth_user_id and a.created_at > now() - interval '30 days'),
      'marks_30d', (select count(*) from public.student_marks m where m.created_by = v.auth_user_id and m.created_at > now() - interval '30 days'),
      'assignments_total', (select count(*) from public.assignments a where a.created_by = v.auth_user_id),
      'marks_total', (select count(*) from public.student_marks m where m.created_by = v.auth_user_id)),
    'recent_assignments', nexora_admin.rows('select id, title, subject, due_date, target_code, created_at from public.assignments where created_by = $1::uuid order by created_at desc limit 10', coalesce(v.auth_user_id::text, '00000000-0000-0000-0000-000000000000')),
    'history', nexora_admin.rows($q$ select created_at, actor_name, action, summary, details from nexora_admin.audit_log
      where target_type = 'teacher' and target_id = $1 order by created_at desc limit 100 $q$, v_id::text));
end $$;

-- New teacher: teacher_code, login_code, access_code and access_code_hash
-- (bcrypt made by the server) are required. Edit: id plus the profile fields.
create or replace function nexora_admin.a_teacher_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'full_name', 120, 'Name', true);
  v_email text := nexora_admin.j_email(p_body, 'email');
  v_phone text := nexora_admin.j_phone(p_body, 'phone');
  v_subjects text[] := nexora_admin.j_subjects(p_body, 'subjects');
  v_classes text[] := nexora_admin.j_classes(p_body, 'classes');
  v_duties text := nexora_admin.j_long(p_body, 'responsibilities', 500, 'Responsibilities');
  v_code text := upper(nexora_admin.j_text(p_body, 'teacher_code', 40, 'Teacher code', true));
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Teacher') end;
  v_status text := coalesce(nullif(p_body ->> 'status', ''), 'active');
  v_before nexora_admin.teachers;
  v_after nexora_admin.teachers;
  v_login text;
  v_access text;
  v_hash text;
  v_user uuid;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  if length(v_name) < 2 then perform nexora_admin.fail('Enter the teacher''s full name.'); end if;
  if v_code !~ '^[A-Z0-9-]{3,40}$' then perform nexora_admin.fail('A teacher code is 3 to 40 letters, digits or hyphens.'); end if;
  if exists (select 1 from nexora_admin.teachers where teacher_code = v_code and id is distinct from v_id) then
    perform nexora_admin.fail(format('Teacher code %s is already in use.', v_code), 'conflict');
  end if;

  if v_id is not null then
    select * into v_before from nexora_admin.teachers where id = v_id for update;
    if v_before.id is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
    update nexora_admin.teachers set full_name = v_name, email = v_email, phone = v_phone, subjects = v_subjects, classes = v_classes,
      responsibilities = v_duties, teacher_code = v_code, updated_at = now()
    where id = v_id returning * into v_after;
    if v_after.auth_user_id is not null then
      update auth.users set raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v_name) where id = v_after.auth_user_id;
    end if;
    perform nexora_admin.audit(p_ctx, 'teacher.update', 'teacher', v_id::text, 'Updated teacher ' || v_name,
      nexora_admin.diff(to_jsonb(v_before) - 'access_code_hash' - 'access_code' - 'updated_at', to_jsonb(v_after) - 'access_code_hash' - 'access_code' - 'updated_at'));
    return jsonb_build_object('ok', true, 'id', v_id);
  end if;

  if v_status not in ('active', 'inactive', 'suspended') then perform nexora_admin.fail('Choose a valid account status.'); end if;
  v_login := upper(btrim(coalesce(nexora_admin.j_text(p_body, 'login_code', 40, 'Login code', true), '')));
  if v_login !~ '^[A-Z0-9-]{6,40}$' then perform nexora_admin.fail('A login code is 6 to 40 letters, digits or hyphens.'); end if;
  if v_login = v_code then perform nexora_admin.fail('The login code must be different from the teacher code.'); end if;
  v_access := nexora_admin.j_teacher_code(p_body, 'access_code');
  if v_access = v_login then perform nexora_admin.fail('The access code must be different from the login code.'); end if;
  v_hash := nexora_admin.j_bcrypt(p_body, 'access_code_hash');
  if exists (select 1 from nexora_admin.teachers where login_code = v_login)
     or exists (select 1 from auth.users where lower(email) = lower(v_login) || '@teachers.nexora.local' and deleted_at is null) then
    perform nexora_admin.fail(format('Login code %s is already in use.', v_login), 'conflict');
  end if;
  if exists (select 1 from nexora_admin.teachers where lower(full_name) = lower(v_name) and (v_email is null or lower(coalesce(email, '')) = v_email or email is null)
             and (v_phone is null or phone = v_phone or phone is null) and status <> 'inactive') and not nexora_admin.j_bool(p_body, 'allow_same_name') then
    perform nexora_admin.fail(format('A teacher named %s already exists. Open their profile instead, or confirm that this is a different person.', v_name), 'duplicate_teacher');
  end if;

  -- Same account scheme as before: <login code>@teachers.nexora.local with the
  -- bcrypt hash of the access code, so every teacher sign-in path keeps working.
  -- A removed teacher's old account keeps its e-mail; move it aside first.
  update auth.users set email = email || '.removed-' || id::text where lower(email) = lower(v_login) || '@teachers.nexora.local' and deleted_at is not null;
  insert into auth.users (email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, banned_until)
  values (lower(v_login) || '@teachers.nexora.local', v_hash, now(), '{"role":"teacher"}', jsonb_build_object('display_name', v_name),
          case when v_status = 'active' then null else 'infinity'::timestamptz end)
  returning id into v_user;
  insert into nexora_admin.teachers (auth_user_id, full_name, email, phone, login_code, access_code_hash, access_code, subjects, classes,
                                     teacher_code, responsibilities, status, active)
  values (v_user, v_name, v_email, v_phone, v_login, v_hash, v_access, v_subjects, v_classes, v_code, v_duties, v_status, v_status = 'active')
  returning id into v_id;
  perform nexora_admin.audit(p_ctx, 'teacher.create', 'teacher', v_id::text, format('Added teacher %s (%s)', v_name, v_code),
    jsonb_build_object('teacher_code', v_code, 'login_code', v_login, 'subjects', v_subjects, 'classes', v_classes, 'status', v_status));
  return jsonb_build_object('ok', true, 'id', v_id, 'teacher_code', v_code, 'login_code', v_login, 'access_code', v_access, 'full_name', v_name);
end $$;

-- New credentials: a new access code (with its bcrypt hash from the server)
-- and, optionally, a new login code. Ends every session of the teacher.
create or replace function nexora_admin.a_teacher_credentials(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v_access text := nexora_admin.j_teacher_code(p_body, 'access_code');
  v_hash text := nexora_admin.j_bcrypt(p_body, 'access_code_hash');
  v_login text := upper(nexora_admin.j_text(p_body, 'login_code', 40, 'Login code'));
  v nexora_admin.teachers;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  perform nexora_admin.need_step_up(p_ctx);
  select * into v from nexora_admin.teachers where id = v_id for update;
  if v.id is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  v_login := coalesce(v_login, v.login_code);
  if v_login !~ '^[A-Z0-9-]{6,40}$' then perform nexora_admin.fail('A login code is 6 to 40 letters, digits or hyphens.'); end if;
  if v_access = v_login then perform nexora_admin.fail('The access code must be different from the login code.'); end if;
  if v_login <> v.login_code and (exists (select 1 from nexora_admin.teachers where login_code = v_login and id <> v_id)
     or exists (select 1 from auth.users where lower(email) = lower(v_login) || '@teachers.nexora.local' and deleted_at is null and id is distinct from v.auth_user_id)) then
    perform nexora_admin.fail(format('Login code %s is already in use.', v_login), 'conflict');
  end if;
  update nexora_admin.teachers set access_code_hash = v_hash, access_code = v_access, login_code = v_login,
    credentials_reset_at = now(), updated_at = now() where id = v_id;
  update auth.users set encrypted_password = v_hash, email = lower(v_login) || '@teachers.nexora.local', updated_at = now() where id = v.auth_user_id;
  delete from auth.nexora_sessions where user_id = v.auth_user_id;
  perform nexora_admin.audit(p_ctx, 'teacher.credentials_reset', 'teacher', v_id::text,
    format('New %s for %s; their sessions were ended', case when v_login <> v.login_code then 'login and access codes' else 'access code' end, v.full_name));
  return jsonb_build_object('ok', true, 'teacher_code', v.teacher_code, 'login_code', v_login, 'access_code', v_access, 'full_name', v.full_name);
end $$;

-- active / inactive / suspended. Anything but active blocks new sign-ins and
-- ends current sessions at once.
create or replace function nexora_admin.a_teacher_status(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v_status text := p_body ->> 'status';
  v_reason text := nexora_admin.j_text(p_body, 'reason', 300, 'Reason');
  v nexora_admin.teachers;
  v_ended int := 0;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  if v_status is null or v_status not in ('active', 'inactive', 'suspended') then perform nexora_admin.fail('Choose active, inactive or suspended.'); end if;
  if v_status = 'suspended' and v_reason is null then perform nexora_admin.fail('Give a reason for the suspension.'); end if;
  update nexora_admin.teachers set status = v_status, active = v_status = 'active', status_reason = case when v_status = 'active' then null else v_reason end,
    updated_at = now() where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  update auth.users set banned_until = case when v_status = 'active' then null else 'infinity'::timestamptz end where id = v.auth_user_id;
  if v_status <> 'active' then
    delete from auth.nexora_sessions where user_id = v.auth_user_id;
    get diagnostics v_ended = row_count;
  end if;
  perform nexora_admin.audit(p_ctx, case v_status when 'active' then 'teacher.activate' when 'suspended' then 'teacher.suspend' else 'teacher.deactivate' end,
    'teacher', v_id::text, format('%s teacher %s%s', case v_status when 'active' then 'Activated' when 'suspended' then 'Suspended' else 'Deactivated' end, v.full_name,
      case when v_ended > 0 then format(' (%s ended)', nexora_admin.plural(v_ended, 'session', 'sessions')) else '' end),
    jsonb_build_object('status', v_status, 'reason', v_reason));
  return jsonb_build_object('ok', true, 'sessions_ended', v_ended);
end $$;

-- ===========================================================================
-- Students (a_student_save, a_student_password, a_student_delete and
-- a_students_import from 20261203120100 are kept)
-- ===========================================================================
create or replace function nexora_admin.a_students_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'students');
  return jsonb_build_object(
    'students', nexora_admin.rows($q$
      select s.id, s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, s.guardian_email,
             s.created_at, s.archived_at, s.archived_reason, (s.auth_user_id is not null) as has_login, u.last_sign_in_at,
             (select c.card_uid from public.student_rfid_cards c where c.student_id = s.id and c.active order by c.created_at desc limit 1) as card_uid,
             (select count(*) from nexora_admin.parent_children pc where pc.student_id = s.id)::int as parents,
             not exists (select 1 from nexora_admin.parent_access_blocks b where b.student_id = s.id) as parent_access,
             a.present, a.marked
      from public.students s
      left join auth.users u on u.id = s.auth_user_id
      left join lateral (select count(*) filter (where r.status = 'Present')::int as present, count(*)::int as marked
                         from public.attendance_records r where r.student_code = s.student_code and r.attendance_date > nexora_admin.school_today() - 30) a on true
      where ($1 = '' or s.student_name ilike '%' || $1 || '%' or s.student_code ilike '%' || $1 || '%' or coalesce(s.guardian_name, '') ilike '%' || $1 || '%')
        and ($2 = '' or s.class_name = $2)
        and (case $3 when 'archived' then s.archived_at is not null when 'all' then true else s.archived_at is null end)
      order by s.class_name, s.student_name limit 5000 $q$,
      coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), ''), coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), ''),
      coalesce(nexora_admin.j_text(p_body, 'status', 20, 'Status'), 'active')),
    'classes', to_jsonb(nexora_admin.known_classes()));
end $$;

create or replace function nexora_admin.a_student_get(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v public.students;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select * into v from public.students where id = v_id;
  if v.id is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  return jsonb_build_object(
    'student', (select to_jsonb(q) from (select s.id, s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name,
       s.guardian_phone, s.guardian_email, s.created_at, s.archived_at, s.archived_reason, s.study_hours, s.teacher_request, s.areas_to_improve,
       (s.auth_user_id is not null) as has_login from public.students s where s.id = v_id) q),
    'account', (select jsonb_build_object('last_sign_in_at', u.last_sign_in_at, 'blocked', u.banned_until > now(),
       'sessions', (select count(*) from auth.nexora_sessions n where n.user_id = u.id and n.expires_at > now()))
       from auth.users u where u.id = v.auth_user_id),
    'parent_access', not exists (select 1 from nexora_admin.parent_access_blocks b where b.student_id = v_id),
    'cards', nexora_admin.rows('select id, card_uid, active, created_at from public.student_rfid_cards where student_id = $1::bigint order by active desc, created_at desc', v_id::text),
    'parents', nexora_admin.rows($q$ select p.id, p.full_name, p.phone, p.email, pc.relationship, p.active from nexora_admin.parent_children pc
      join nexora_admin.parents p on p.id = pc.parent_id where pc.student_id = $1::bigint order by p.full_name $q$, v_id::text),
    'attendance', nexora_admin.rows($q$ select id, attendance_date, status, is_late, source, scanned_at, device_id, corrected_at, corrected_by
      from public.attendance_records where student_code = $1 order by attendance_date desc limit 180 $q$, v.student_code),
    'summary', (select jsonb_build_object('days', count(*), 'present', count(*) filter (where status = 'Present'), 'late', count(*) filter (where status = 'Present' and is_late),
      'absent', count(*) filter (where status = 'Absent'), 'leave', count(*) filter (where status = 'Leave')) from public.attendance_records where student_code = v.student_code),
    'marks', nexora_admin.rows($q$ select m.id, m.assessed_on, m.exam_name, m.subject, m.marks_obtained, m.marks_total,
      round(100.0 * m.marks_obtained / nullif(m.marks_total, 0), 1) as percent, m.teacher_note
      from public.student_marks m where m.student_id = $1::bigint order by m.assessed_on desc limit 120 $q$, v_id::text),
    'assignments', nexora_admin.rows($q$ select a.id, a.title, a.subject, a.due_date, coalesce(l.status, 'No response') as status, l.updated_at
      from public.assignments a left join lateral (select u.status, u.updated_at from public.student_updates u
        where u.assignment_id = a.id and u.student_code = $1 and u.status in ('Completed', 'Not Completed') order by u.updated_at desc limit 1) l on true
      where a.target_code in ('ALL', $1, 'CLASS:' || $2) order by a.due_date desc nulls last, a.id desc limit 60 $q$, v.student_code, v.class_name),
    'parent_visits', (select jsonb_build_object('total', count(*), 'last_30_days', count(*) filter (where created_at > now() - interval '30 days'), 'last', max(created_at))
      from nexora_admin.parent_access_log where student_code = v.student_code and success),
    'corrections', nexora_admin.rows($q$ select created_at, attendance_date, before, after, reason, actor_name from nexora_admin.attendance_corrections
      where student_code = $1 order by created_at desc limit 50 $q$, v.student_code),
    'history', nexora_admin.rows($q$ select created_at, actor_name, action, summary from nexora_admin.audit_log
      where target_type = 'student' and target_id = $1 order by created_at desc limit 100 $q$, v_id::text));
end $$;

create or replace function nexora_admin.a_student_archive(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v_reason text := nexora_admin.j_reason(p_body);
  v public.students;
  v_cards int;
begin
  perform nexora_admin.need(p_ctx, 'students');
  update public.students set archived_at = now(), archived_reason = v_reason where id = v_id and archived_at is null returning * into v;
  if v.id is null then perform nexora_admin.fail('Student not found, or already archived.', 'not_found'); end if;
  update public.student_rfid_cards set active = false where student_id = v_id and active;
  get diagnostics v_cards = row_count;
  if v.auth_user_id is not null then
    update auth.users set banned_until = 'infinity' where id = v.auth_user_id;
    delete from auth.nexora_sessions where user_id = v.auth_user_id;
  end if;
  perform nexora_admin.audit(p_ctx, 'student.archive', 'student', v_id::text, format('Archived %s (%s, %s)', v.student_name, v.student_code, v.class_name),
    jsonb_build_object('reason', v_reason, 'cards_deactivated', v_cards));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_student_restore(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v public.students;
begin
  perform nexora_admin.need(p_ctx, 'students');
  update public.students set archived_at = null, archived_reason = null where id = v_id and archived_at is not null returning * into v;
  if v.id is null then perform nexora_admin.fail('Student not found, or not archived.', 'not_found'); end if;
  if v.auth_user_id is not null then update auth.users set banned_until = null where id = v.auth_user_id; end if;
  perform nexora_admin.audit(p_ctx, 'student.restore', 'student', v_id::text, format('Restored %s (%s); assign an RFID card again if needed', v.student_name, v.student_code));
  return jsonb_build_object('ok', true);
end $$;

-- Body: ids (array), op: move | archive | restore, class_name (move), reason (archive).
create or replace function nexora_admin.a_students_bulk(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_op text := p_body ->> 'op';
  v_class text;
  v_ids bigint[];
  v_id bigint;
  v_done int := 0;
  v_failed jsonb := '[]';
begin
  perform nexora_admin.need(p_ctx, 'students');
  if jsonb_typeof(p_body -> 'ids') <> 'array' or jsonb_array_length(p_body -> 'ids') = 0 then perform nexora_admin.fail('Choose at least one student.'); end if;
  if jsonb_array_length(p_body -> 'ids') > 1000 then perform nexora_admin.fail('Choose at most 1000 students at a time.'); end if;
  if exists (select 1 from jsonb_array_elements_text(p_body -> 'ids') x where x !~ '^[0-9]{1,15}$') then perform nexora_admin.fail('The student list is not valid.'); end if;
  select array_agg(x::bigint) into v_ids from jsonb_array_elements_text(p_body -> 'ids') x;
  if v_op = 'move' then
    v_class := (nexora_admin.j_classes(jsonb_build_object('c', p_body -> 'class_name'), 'c', 1))[1];
    if v_class is null then perform nexora_admin.fail('Choose the class to move the students to.'); end if;
    update public.students set class_name = v_class where id = any (v_ids) and class_name <> v_class;
    get diagnostics v_done = row_count;
    perform nexora_admin.audit(p_ctx, 'student.bulk_move', 'student', null, format('Moved %s to %s', nexora_admin.plural(v_done, 'student', 'students'), v_class),
      jsonb_build_object('ids', v_ids));
  elsif v_op in ('archive', 'restore') then
    if v_op = 'archive' then perform nexora_admin.j_reason(p_body); end if;
    foreach v_id in array v_ids loop
      begin
        if v_op = 'archive' then
          perform nexora_admin.a_student_archive(p_ctx, jsonb_build_object('id', v_id, 'reason', p_body ->> 'reason'));
        else
          perform nexora_admin.a_student_restore(p_ctx, jsonb_build_object('id', v_id));
        end if;
        v_done := v_done + 1;
      exception when others then
        v_failed := v_failed || jsonb_build_object('id', v_id, 'error', case when sqlstate = 'P0001' then sqlerrm else 'Could not be changed.' end);
      end;
    end loop;
  else
    perform nexora_admin.fail('Unknown bulk action.');
  end if;
  return jsonb_build_object('ok', true, 'done', v_done, 'failed', v_failed);
end $$;

-- ===========================================================================
-- Parents (a_parent_save, a_parent_delete, a_parent_activity and
-- a_parent_requests from earlier migrations are kept)
-- ===========================================================================
create or replace function nexora_admin.a_parents_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'parents');
  return jsonb_build_object('parents', nexora_admin.rows($q$
    select p.id, p.full_name, p.phone, p.email, p.address, p.notes, p.active, p.created_at,
           coalesce((select jsonb_agg(jsonb_build_object('student_id', s.id, 'student_name', s.student_name, 'student_code', s.student_code,
                       'class_name', s.class_name, 'relationship', pc.relationship,
                       'access', not exists (select 1 from nexora_admin.parent_access_blocks b where b.student_id = s.id)) order by s.student_name)
                     from nexora_admin.parent_children pc join public.students s on s.id = pc.student_id where pc.parent_id = p.id), '[]') as children,
           (select max(l.created_at) from nexora_admin.parent_access_log l join nexora_admin.parent_children pc on pc.parent_id = p.id
             join public.students s on s.id = pc.student_id where l.student_code = s.student_code and l.success) as last_portal_visit
    from nexora_admin.parents p
    where $1 = '' or p.full_name ilike '%' || $1 || '%' or coalesce(p.phone, '') ilike '%' || $1 || '%' or coalesce(p.email, '') ilike '%' || $1 || '%'
       or exists (select 1 from nexora_admin.parent_children pc join public.students s on s.id = pc.student_id
                  where pc.parent_id = p.id and (s.student_name ilike '%' || $1 || '%' or s.student_code ilike '%' || $1 || '%'))
    order by p.active desc, p.full_name limit 5000 $q$, coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '')),
    'blocked', nexora_admin.rows($q$ select b.student_id, s.student_name, s.student_code, s.class_name, b.reason, b.created_at, b.created_by
      from nexora_admin.parent_access_blocks b join public.students s on s.id = b.student_id order by b.created_at desc $q$),
    'portal', coalesce((select value from nexora_admin.settings where key = 'portal'), '{}'));
end $$;

-- Pause or allow parent portal access. Body: enabled, reason, and either
-- student_ids or parent_id (all of that parent's children).
create or replace function nexora_admin.a_parent_access(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_enabled boolean := nexora_admin.j_bool(p_body, 'enabled');
  v_reason text := nexora_admin.j_text(p_body, 'reason', 300, 'Reason');
  v_ids bigint[];
  v_n int;
  v_names text;
begin
  perform nexora_admin.need(p_ctx, 'parents');
  if coalesce(p_body ->> 'parent_id', '') <> '' then
    select array_agg(student_id) into v_ids from nexora_admin.parent_children where parent_id = nexora_admin.j_id(p_body, 'parent_id', 'Parent');
  elsif jsonb_typeof(p_body -> 'student_ids') = 'array' then
    if exists (select 1 from jsonb_array_elements_text(p_body -> 'student_ids') x where x !~ '^[0-9]{1,15}$') then perform nexora_admin.fail('The student list is not valid.'); end if;
    select array_agg(x::bigint) into v_ids from jsonb_array_elements_text(p_body -> 'student_ids') x;
  end if;
  select array_agg(id) into v_ids from public.students where id = any (coalesce(v_ids, '{}'));
  if v_ids is null then perform nexora_admin.fail('Choose the children whose parent access changes.'); end if;
  if not v_enabled and v_reason is null then perform nexora_admin.fail('Give a reason for pausing parent access.'); end if;
  if v_enabled then
    delete from nexora_admin.parent_access_blocks where student_id = any (v_ids);
  else
    insert into nexora_admin.parent_access_blocks (student_id, reason, created_by)
    select x, v_reason, p_ctx ->> 'name' from unnest(v_ids) x
    on conflict (student_id) do update set reason = excluded.reason, created_by = excluded.created_by, created_at = now();
  end if;
  get diagnostics v_n = row_count;
  select string_agg(student_name, ', ' order by student_name) into v_names from public.students where id = any (v_ids);
  perform nexora_admin.audit(p_ctx, case when v_enabled then 'parent.access_on' else 'parent.access_off' end, 'parent_access', array_to_string(v_ids, ','),
    format('%s parent portal access for %s', case when v_enabled then 'Allowed' else 'Paused' end, v_names), jsonb_build_object('reason', v_reason));
  return jsonb_build_object('ok', true, 'changed', v_n);
end $$;

create or replace function nexora_admin.a_parent_messages(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'parents');
  return jsonb_build_object('messages', nexora_admin.rows($q$
    select m.id, m.student_code, s.student_name, s.class_name, m.parent_name, m.contact, m.subject, m.message, m.status, m.response,
           m.responded_at, m.responded_by, m.created_at
    from nexora_admin.parent_messages m left join public.students s on s.student_code = m.student_code
    where ($1 = '' or m.status = $1 or ($1 = 'pending' and m.status <> 'resolved'))
      and ($2 = '' or m.subject ilike '%' || $2 || '%' or m.message ilike '%' || $2 || '%' or m.parent_name ilike '%' || $2 || '%'
           or m.student_code ilike '%' || $2 || '%' or coalesce(s.student_name, '') ilike '%' || $2 || '%')
    order by (m.status = 'resolved'), m.created_at desc limit 500 $q$,
    coalesce(nexora_admin.j_text(p_body, 'status', 20, 'Status'), ''), coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '')));
end $$;

create or replace function nexora_admin.a_parent_message_update(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Request');
  v_status text := p_body ->> 'status';
  v_response text := nexora_admin.j_long(p_body, 'response', 2000, 'Reply');
  v nexora_admin.parent_messages;
begin
  perform nexora_admin.need(p_ctx, 'parents');
  if v_status is null or v_status not in ('open', 'in_progress', 'resolved') then perform nexora_admin.fail('Choose a status.'); end if;
  update nexora_admin.parent_messages set status = v_status, response = coalesce(v_response, response),
    responded_at = case when v_response is not null then now() else responded_at end,
    responded_by = case when v_response is not null then p_ctx ->> 'name' else responded_by end
  where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Request not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'parent.request', 'parent_request', v_id::text, format('Parent request "%s" (%s): %s', v.subject, v.student_code, replace(v_status, '_', ' ')),
    jsonb_build_object('response', v_response));
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Attendance and RFID
-- ===========================================================================
-- Body: date, class_name, search, status (present | late | absent | leave | unmarked | corrected).
create or replace function nexora_admin.a_attendance_records(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_date date := coalesce(nexora_admin.j_date(p_body, 'date', 'Date'), nexora_admin.school_today());
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object('date', v_date, 'records', nexora_admin.rows($q$
    select s.id as student_id, s.student_code, s.student_name, s.class_name, r.id, r.status, r.is_late, r.source, r.scanned_at, r.device_id,
           r.created_at, r.corrected_at, r.corrected_by
    from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date = $1::date
    where s.archived_at is null and ($2 = '' or s.class_name = $2)
      and ($3 = '' or s.student_name ilike '%' || $3 || '%' or s.student_code ilike '%' || $3 || '%')
      and (case $4 when 'present' then r.status = 'Present' when 'late' then r.status = 'Present' and r.is_late
                   when 'absent' then r.status = 'Absent' when 'leave' then r.status = 'Leave' when 'unmarked' then r.id is null
                   when 'corrected' then r.corrected_at is not null else true end)
    order by s.class_name, s.student_name limit 5000 $q$, v_date::text,
    coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), ''), coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), ''),
    coalesce(nexora_admin.j_text(p_body, 'status', 20, 'Status'), '')));
end $$;

-- Changes one day's status. The original tap time, reader and source stay on
-- the record; the change, its reason and who made it go to the corrections log.
create or replace function nexora_admin.a_attendance_correct(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_date date := nexora_admin.j_date(p_body, 'date', 'Date', true);
  v_code text := upper(nexora_admin.j_text(p_body, 'student_code', 40, 'Student', true));
  v_status text := p_body ->> 'status';
  v_late boolean;
  v_reason text := nexora_admin.j_reason(p_body);
  v_name text;
  v_before public.attendance_records;
  v_after public.attendance_records;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  if v_status is null or v_status not in ('Present', 'Absent', 'Leave') then perform nexora_admin.fail('Status must be Present, Absent or Leave.'); end if;
  if v_date > nexora_admin.school_today() then perform nexora_admin.fail('Attendance cannot be recorded for a future date.'); end if;
  v_late := v_status = 'Present' and nexora_admin.j_bool(p_body, 'is_late');
  select student_name into v_name from public.students where student_code = v_code;
  if v_name is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  select * into v_before from public.attendance_records where student_code = v_code and attendance_date = v_date for update;
  if v_before.id is not null and v_before.status = v_status and v_before.is_late = v_late then
    perform nexora_admin.fail('That is already the recorded status.');
  end if;
  if v_before.id is null then
    insert into public.attendance_records (student_code, attendance_date, status, is_late, source, marked_by, corrected_at, corrected_by)
    values (v_code, v_date, v_status, v_late, 'manual', nexora_admin.principal_user_id(), now(), p_ctx ->> 'name') returning * into v_after;
  else
    update public.attendance_records set status = v_status, is_late = v_late, corrected_at = now(), corrected_by = p_ctx ->> 'name'
    where id = v_before.id returning * into v_after;
  end if;
  insert into nexora_admin.attendance_corrections (attendance_id, student_code, attendance_date, before, after, reason, account_id, actor_name)
  values (v_after.id, v_code, v_date,
    case when v_before.id is not null then jsonb_build_object('status', v_before.status, 'is_late', v_before.is_late, 'source', v_before.source,
      'scanned_at', v_before.scanned_at, 'device_id', v_before.device_id) end,
    jsonb_build_object('status', v_status, 'is_late', v_late), v_reason, (p_ctx ->> 'account_id')::uuid, p_ctx ->> 'name');
  perform nexora_admin.audit(p_ctx, 'attendance.correct', 'attendance', v_code || ':' || v_date,
    format('%s on %s: %s → %s%s', v_name, v_date,
      coalesce(v_before.status || case when v_before.is_late then ' (late)' else '' end, 'not marked'), v_status, case when v_late then ' (late)' else '' end),
    jsonb_build_object('reason', v_reason, 'before', case when v_before.id is not null then jsonb_build_object('status', v_before.status, 'is_late', v_before.is_late, 'source', v_before.source) end,
      'after', jsonb_build_object('status', v_status, 'is_late', v_late)));
  return jsonb_build_object('ok', true, 'id', v_after.id);
end $$;

-- Removes a day's record (back to "not marked"). The record is copied into
-- the corrections log first; RFID taps stay in the scan log.
create or replace function nexora_admin.a_attendance_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Record');
  v_reason text := nexora_admin.j_reason(p_body);
  v public.attendance_records;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  perform nexora_admin.need_step_up(p_ctx);
  delete from public.attendance_records where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Record not found.', 'not_found'); end if;
  insert into nexora_admin.attendance_corrections (attendance_id, student_code, attendance_date, before, after, reason, account_id, actor_name)
  values (v.id, v.student_code, v.attendance_date, to_jsonb(v) - 'id', null, v_reason, (p_ctx ->> 'account_id')::uuid, p_ctx ->> 'name');
  perform nexora_admin.audit(p_ctx, 'attendance.delete', 'attendance', v.student_code || ':' || v.attendance_date,
    format('Removed the %s record of %s (%s)', v.attendance_date, v.student_code, v.status), jsonb_build_object('reason', v_reason, 'before', to_jsonb(v)));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_attendance_corrections(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object('corrections', nexora_admin.rows($q$
    select c.id, c.created_at, c.attendance_date, c.student_code, s.student_name, s.class_name, c.before, c.after, c.reason, c.actor_name
    from nexora_admin.attendance_corrections c left join public.students s on s.student_code = c.student_code
    where ($1 = '' or c.student_code ilike '%' || $1 || '%' or coalesce(s.student_name, '') ilike '%' || $1 || '%' or c.reason ilike '%' || $1 || '%')
    order by c.created_at desc limit 500 $q$, coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '')));
end $$;

-- Live view: today's totals, newest taps (after since_id), readers.
create or replace function nexora_admin.a_attendance_live(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_today date := nexora_admin.school_today();
  v_since bigint := case when coalesce(p_body ->> 'since_id', '') ~ '^[0-9]{1,15}$' then (p_body ->> 'since_id')::bigint else 0 end;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object('date', v_today, 'server_time', now(),
    'today', (select jsonb_build_object('students', (select count(*) from public.students where archived_at is null),
        'present', count(*) filter (where r.status = 'Present'), 'late', count(*) filter (where r.status = 'Present' and r.is_late),
        'absent', count(*) filter (where r.status = 'Absent'), 'leave', count(*) filter (where r.status = 'Leave'),
        'rfid', count(*) filter (where r.source = 'rfid'))
      from public.attendance_records r join public.students s on s.student_code = r.student_code and s.archived_at is null where r.attendance_date = v_today),
    'taps', nexora_admin.rows($q$ select e.id, e.scanned_at, e.received_at, e.result, e.device_id, e.card_uid, e.is_late, s.student_name, s.class_name, s.student_code
      from public.rfid_scan_events e left join public.students s on s.id = e.student_id
      where e.id > $1::bigint and e.attendance_date = $2::date order by e.id desc limit 100 $q$, v_since::text, v_today::text),
    'devices', nexora_admin.rows($q$ select device_id, firmware_version, wifi_rssi, queued_scans, last_seen_at, last_scan_at,
      last_seen_at > now() - interval '10 minutes' as online from public.rfid_devices order by device_id $q$));
end $$;

-- One student's attendance over a period, with corrections and taps.
create or replace function nexora_admin.a_attendance_student(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v_from date := coalesce(nexora_admin.j_date(p_body, 'from', 'From'), nexora_admin.school_today() - 89);
  v_to date := coalesce(nexora_admin.j_date(p_body, 'to', 'To'), nexora_admin.school_today());
  v public.students;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  select * into v from public.students where id = v_id;
  if v.id is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  return jsonb_build_object('student', jsonb_build_object('id', v.id, 'student_code', v.student_code, 'student_name', v.student_name, 'class_name', v.class_name),
    'records', nexora_admin.rows($q$ select id, attendance_date, status, is_late, source, scanned_at, device_id, corrected_at, corrected_by
      from public.attendance_records where student_code = $1 and attendance_date between $2::date and $3::date order by attendance_date desc $q$,
      v.student_code, v_from::text, v_to::text),
    'taps', nexora_admin.rows($q$ select scanned_at, device_id, result, card_uid from public.rfid_scan_events
      where student_id = $1::bigint and attendance_date between $2::date and $3::date order by scanned_at desc limit 500 $q$, v.id::text, v_from::text, v_to::text),
    'corrections', nexora_admin.rows($q$ select created_at, attendance_date, before, after, reason, actor_name from nexora_admin.attendance_corrections
      where student_code = $1 and attendance_date between $2::date and $3::date order by created_at desc $q$, v.student_code, v_from::text, v_to::text));
end $$;

create or replace function nexora_admin.a_rfid_overview(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object(
    'devices', nexora_admin.rows($q$ select device_id, firmware_version, wifi_rssi, queued_scans, last_seen_at, last_scan_at, created_at,
      last_seen_at > now() - interval '10 minutes' as online,
      (select count(*) from public.rfid_scan_events e where e.device_id = d.device_id and e.attendance_date = nexora_admin.school_today())::int as taps_today
      from public.rfid_devices d order by device_id $q$),
    'cards', nexora_admin.rows($q$ select c.id, c.card_uid, c.active, c.created_at, s.id as student_id, s.student_name, s.student_code, s.class_name,
      s.archived_at is not null as archived
      from public.student_rfid_cards c join public.students s on s.id = c.student_id order by c.active desc, s.class_name, s.student_name limit 5000 $q$),
    'unknown', nexora_admin.rows($q$ select e.card_uid, count(*)::int as taps, max(e.scanned_at) as last_tap, min(e.device_id) as device_id
      from public.rfid_scan_events e
      where e.result = 'unregistered_card' and e.scanned_at > now() - interval '14 days'
        and not exists (select 1 from public.student_rfid_cards c where c.card_uid = e.card_uid and c.active)
      group by e.card_uid order by max(e.scanned_at) desc limit 50 $q$),
    'repeats', nexora_admin.rows($q$ select e.id, e.scanned_at, e.device_id, e.card_uid, s.student_name, s.class_name
      from public.rfid_scan_events e left join public.students s on s.id = e.student_id
      where e.result = 'already_marked' and e.attendance_date = nexora_admin.school_today() order by e.scanned_at desc limit 200 $q$),
    'errors', nexora_admin.rows($q$ select e.id, e.scanned_at, e.device_id, e.card_uid, e.result, s.student_name
      from public.rfid_scan_events e left join public.students s on s.id = e.student_id
      where e.result in ('student_unavailable', 'unregistered_card') and e.scanned_at > now() - interval '7 days'
      order by e.scanned_at desc limit 200 $q$),
    'without_card', nexora_admin.rows($q$ select s.id, s.student_code, s.student_name, s.class_name from public.students s
      where s.archived_at is null and not exists (select 1 from public.student_rfid_cards c where c.student_id = s.id and c.active)
      order by s.class_name, s.student_name limit 2000 $q$),
    'duplicates', nexora_admin.rows($q$ select s.id as student_id, s.student_name, s.class_name, array_agg(c.card_uid order by c.created_at) as cards
      from public.student_rfid_cards c join public.students s on s.id = c.student_id where c.active group by s.id having count(*) > 1 $q$));
end $$;

-- A lost or broken card: the student's old cards are switched off and the new
-- one is assigned. Old taps stay in the scan log.
create or replace function nexora_admin.a_card_replace(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_uid text := nexora_admin.j_card(p_body);
  v_id bigint := nexora_admin.j_id(p_body, 'student_id', 'Student');
  v_reason text := nexora_admin.j_reason(p_body);
  v_old text;
  v_name text;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  if v_uid is null then perform nexora_admin.fail('Enter the new card UID.'); end if;
  select student_name into v_name from public.students where id = v_id and archived_at is null;
  if v_name is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  select string_agg(card_uid, ', ') into v_old from public.student_rfid_cards where student_id = v_id and active and card_uid <> v_uid;
  perform nexora_admin.assign_card(p_ctx, v_id, v_uid);
  perform nexora_admin.audit(p_ctx, 'card.replace', 'student', v_id::text, format('Replaced card %s of %s with %s', coalesce(v_old, '(none)'), v_name, v_uid),
    jsonb_build_object('reason', v_reason, 'old_cards', v_old, 'new_card', v_uid));
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Academics
-- ===========================================================================
-- Body: from, to, class_name, subject, exam_name, threshold (percent, default 40).
create or replace function nexora_admin.a_academics(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_from text := coalesce(nexora_admin.j_date(p_body, 'from', 'From'), nexora_admin.school_today() - 365)::text;
  v_to text := coalesce(nexora_admin.j_date(p_body, 'to', 'To'), nexora_admin.school_today())::text;
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_subject text := coalesce(nexora_admin.j_text(p_body, 'subject', 80, 'Subject'), '');
  v_exam text := coalesce(nexora_admin.j_text(p_body, 'exam_name', 120, 'Exam'), '');
  v_threshold text := coalesce(nexora_admin.j_numeric(p_body, 'threshold', 'Threshold', false), 40)::text;
  v_base text := $b$
    with m as (
      select m.*, s.student_code, s.student_name, s.class_name, 100.0 * m.marks_obtained / m.marks_total as pct
      from public.student_marks m join public.students s on s.id = m.student_id and s.archived_at is null
      where m.assessed_on between $1::date and $2::date and ($3 = '' or s.class_name = $3) and ($4 = '' or m.subject = $4) and ($5 = '' or m.exam_name = $5)
    ) $b$;
begin
  perform nexora_admin.need(p_ctx, 'reports');
  return jsonb_build_object(
    'summary', (nexora_admin.rows(v_base || $q$ select count(*)::int as marks, count(distinct student_id)::int as students,
      round(avg(pct), 1) as average, round(100.0 * count(*) filter (where pct >= $6::numeric) / nullif(count(*), 0), 1) as pass_rate,
      round(max(pct), 1) as highest, round(min(pct), 1) as lowest from m $q$, v_from, v_to, v_class, v_subject, v_exam, v_threshold)) -> 0,
    'by_subject', nexora_admin.rows(v_base || $q$ select subject, count(*)::int as marks, round(avg(pct), 1) as average,
      round(100.0 * count(*) filter (where pct >= $6::numeric) / count(*), 1) as pass_rate from m group by subject order by subject $q$,
      v_from, v_to, v_class, v_subject, v_exam, v_threshold),
    'by_class', nexora_admin.rows(v_base || $q$ select class_name, count(distinct student_id)::int as students, round(avg(pct), 1) as average,
      round(100.0 * count(*) filter (where pct >= $6::numeric) / count(*), 1) as pass_rate from m group by class_name order by class_name $q$,
      v_from, v_to, v_class, v_subject, v_exam, v_threshold),
    'by_exam', nexora_admin.rows(v_base || $q$ select exam_name, min(assessed_on) as first_date, count(*)::int as marks, round(avg(pct), 1) as average
      from m group by exam_name order by min(assessed_on) desc limit 50 $q$, v_from, v_to, v_class, v_subject, v_exam, v_threshold),
    'distribution', nexora_admin.rows(v_base || $q$ select b.label, count(m.id)::int as marks
      from (values (1, '0–39', 0, 40), (2, '40–59', 40, 60), (3, '60–74', 60, 75), (4, '75–89', 75, 90), (5, '90–100', 90, 101)) b(o, label, lo, hi)
      left join m on m.pct >= b.lo and m.pct < b.hi group by b.o, b.label order by b.o $q$, v_from, v_to, v_class, v_subject, v_exam, v_threshold),
    'support', nexora_admin.rows(v_base || $q$ select student_id as id, student_code, student_name, class_name, count(*)::int as marks,
      round(avg(pct), 1) as average, (array_agg(subject order by pct))[1] as weakest_subject
      from m group by student_id, student_code, student_name, class_name having avg(pct) < $6::numeric
      order by avg(pct) limit 200 $q$, v_from, v_to, v_class, v_subject, v_exam, v_threshold),
    'top', nexora_admin.rows(v_base || $q$ select student_id as id, student_code, student_name, class_name, round(avg(pct), 1) as average, count(*)::int as marks
      from m group by student_id, student_code, student_name, class_name having count(*) >= 1 order by avg(pct) desc limit 10 $q$,
      v_from, v_to, v_class, v_subject, v_exam, v_threshold),
    'exams', coalesce((select jsonb_agg(distinct exam_name) from public.student_marks), '[]'));
end $$;

create or replace function nexora_admin.a_marks_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_limit int := case when coalesce(p_body ->> 'limit', '') ~ '^[0-9]{1,4}$' then least(1000, greatest(1, (p_body ->> 'limit')::int)) else 200 end;
  v_offset int := case when coalesce(p_body ->> 'offset', '') ~ '^[0-9]{1,6}$' then (p_body ->> 'offset')::int else 0 end;
  v_sql text := $q$
    select m.id, m.assessed_on, s.id as student_id, s.student_code, s.student_name, s.class_name, m.exam_name, m.subject, m.marks_obtained, m.marks_total,
           round(100.0 * m.marks_obtained / m.marks_total, 1) as percent, m.teacher_note,
           coalesce(u.raw_user_meta_data ->> 'display_name', 'Teacher') as entered_by, m.created_at
    from public.student_marks m join public.students s on s.id = m.student_id left join auth.users u on u.id = m.created_by
    where ($1 = '' or s.student_name ilike '%' || $1 || '%' or s.student_code ilike '%' || $1 || '%' or m.exam_name ilike '%' || $1 || '%')
      and ($2 = '' or s.class_name = $2) and ($3 = '' or m.subject = $3) and ($4 = '' or m.exam_name = $4)
    order by m.assessed_on desc, s.class_name, s.student_name $q$;
  v_args text[] := array[coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), ''), coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), ''),
    coalesce(nexora_admin.j_text(p_body, 'subject', 80, 'Subject'), ''), coalesce(nexora_admin.j_text(p_body, 'exam_name', 120, 'Exam'), '')];
  v_total bigint;
begin
  perform nexora_admin.need(p_ctx, 'reports');
  execute format('select count(*) from (%s) q', v_sql) into v_total using v_args[1], v_args[2], v_args[3], v_args[4];
  return jsonb_build_object('total', v_total, 'limit', v_limit, 'offset', v_offset,
    'marks', nexora_admin.rows(v_sql || format(' limit %s offset %s', v_limit, v_offset), v_args[1], v_args[2], v_args[3], v_args[4]));
end $$;

-- Add or correct one mark. Body: id? student_id, exam_name, subject,
-- marks_obtained, marks_total, assessed_on, teacher_note, reason (corrections).
create or replace function nexora_admin.a_mark_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Mark') end;
  v_student bigint := nexora_admin.j_id(p_body, 'student_id', 'Student');
  v_exam text := nexora_admin.j_text(p_body, 'exam_name', 120, 'Exam', true);
  v_subject text := (nexora_admin.j_subjects(jsonb_build_object('s', p_body -> 'subject'), 's', 1))[1];
  v_got numeric := nexora_admin.j_numeric(p_body, 'marks_obtained', 'Marks obtained');
  v_total numeric := nexora_admin.j_numeric(p_body, 'marks_total', 'Maximum marks');
  v_on date := coalesce(nexora_admin.j_date(p_body, 'assessed_on', 'Date'), nexora_admin.school_today());
  v_note text := nexora_admin.j_text(p_body, 'teacher_note', 500, 'Note');
  v_before public.student_marks;
  v_after public.student_marks;
  v_name text;
begin
  perform nexora_admin.need(p_ctx, 'students');
  if v_subject is null then perform nexora_admin.fail('Subject is required.'); end if;
  if v_total <= 0 or v_total > 1000 then perform nexora_admin.fail('Maximum marks must be between 0.01 and 1000.'); end if;
  if v_got > v_total then perform nexora_admin.fail(format('Marks obtained (%s) cannot be more than the maximum (%s).', v_got, v_total)); end if;
  select student_name into v_name from public.students where id = v_student;
  if v_name is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  if v_id is not null then
    select * into v_before from public.student_marks where id = v_id for update;
    if v_before.id is null then perform nexora_admin.fail('Mark not found.', 'not_found'); end if;
    perform nexora_admin.j_reason(p_body);
    update public.student_marks set student_id = v_student, exam_name = v_exam, subject = v_subject, marks_obtained = v_got, marks_total = v_total,
      assessed_on = v_on, teacher_note = v_note where id = v_id returning * into v_after;
    perform nexora_admin.audit(p_ctx, 'marks.update', 'marks', v_id::text, format('Changed %s''s %s mark in %s: %s/%s → %s/%s', v_name, v_subject, v_exam,
      v_before.marks_obtained, v_before.marks_total, v_got, v_total),
      jsonb_build_object('reason', p_body ->> 'reason', 'changes', nexora_admin.diff(to_jsonb(v_before), to_jsonb(v_after))));
  else
    if exists (select 1 from public.student_marks where student_id = v_student and lower(exam_name) = lower(v_exam) and lower(subject) = lower(v_subject)) then
      perform nexora_admin.fail(format('%s already has a %s mark for %s. Edit that mark instead.', v_name, v_subject, v_exam), 'conflict');
    end if;
    insert into public.student_marks (student_id, exam_name, subject, marks_obtained, marks_total, assessed_on, teacher_note, created_by)
    values (v_student, v_exam, v_subject, v_got, v_total, v_on, v_note, nexora_admin.principal_user_id()) returning * into v_after;
    perform nexora_admin.audit(p_ctx, 'marks.create', 'marks', v_after.id::text, format('Added %s''s %s mark in %s: %s/%s', v_name, v_subject, v_exam, v_got, v_total));
  end if;
  return jsonb_build_object('ok', true, 'id', v_after.id);
end $$;

create or replace function nexora_admin.a_mark_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Mark');
  v_reason text := nexora_admin.j_reason(p_body);
  v public.student_marks;
begin
  perform nexora_admin.need(p_ctx, 'students');
  perform nexora_admin.need_step_up(p_ctx);
  delete from public.student_marks where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Mark not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'marks.delete', 'marks', v_id::text, format('Deleted a %s mark (%s, %s/%s) of student %s', v.subject, v.exam_name, v.marks_obtained, v.marks_total, v.student_id),
    jsonb_build_object('reason', v_reason, 'before', to_jsonb(v)));
  return jsonb_build_object('ok', true);
end $$;

-- Subjects
create or replace function nexora_admin.a_subjects_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'settings');
  return jsonb_build_object('subjects', nexora_admin.rows($q$
    select sj.name, sj.code, sj.created_at,
           (select count(*) from public.student_marks m where m.subject = sj.name)::int as marks,
           (select count(*) from nexora_admin.teachers t where sj.name = any (t.subjects))::int as teachers
    from nexora_admin.subjects sj order by sj.name $q$));
end $$;

create or replace function nexora_admin.a_subject_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_name text := nexora_admin.j_text(p_body, 'name', 80, 'Subject', true);
  v_code text := upper(nexora_admin.j_text(p_body, 'code', 20, 'Subject code'));
  v_from text := nexora_admin.j_text(p_body, 'rename_from', 80, 'Subject');
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if v_code is not null and v_code !~ '^[A-Z0-9-]{1,20}$' then perform nexora_admin.fail('A subject code is up to 20 letters, digits or hyphens.'); end if;
  if v_from is not null and v_from <> v_name then
    if exists (select 1 from nexora_admin.subjects where name = v_name) then perform nexora_admin.fail(format('Subject %s already exists.', v_name), 'conflict'); end if;
    update nexora_admin.subjects set name = v_name, code = v_code where name = v_from;
    if not found then perform nexora_admin.fail('Subject not found.', 'not_found'); end if;
    update nexora_admin.teachers set subjects = array_replace(subjects, v_from, v_name) where v_from = any (subjects);
    update public.pulse_timetable set subject = v_name where subject = v_from;
    perform nexora_admin.audit(p_ctx, 'subject.rename', 'subject', v_name, format('Renamed subject %s to %s (existing marks keep their subject name)', v_from, v_name));
  else
    insert into nexora_admin.subjects (name, code) values (v_name, v_code) on conflict (name) do update set code = excluded.code;
    perform nexora_admin.audit(p_ctx, 'subject.save', 'subject', v_name, 'Saved subject ' || v_name);
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_subject_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare v_name text := nexora_admin.j_text(p_body, 'name', 80, 'Subject', true);
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if exists (select 1 from nexora_admin.teachers where v_name = any (subjects)) then
    perform nexora_admin.fail(format('Teachers still teach %s. Change their subjects first.', v_name), 'conflict');
  end if;
  delete from nexora_admin.subjects where name = v_name;
  if not found then perform nexora_admin.fail('Subject not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'subject.delete', 'subject', v_name, 'Removed subject ' || v_name || ' from the list (marks are kept)');
  return jsonb_build_object('ok', true);
end $$;

-- Academic years
create or replace function nexora_admin.a_years_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'settings');
  return jsonb_build_object('years', nexora_admin.rows('select id, name, starts_on, ends_on, is_current, created_at from nexora_admin.academic_years order by starts_on desc nulls last, name desc'));
end $$;

create or replace function nexora_admin.a_year_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Academic year') end;
  v_name text := nexora_admin.j_text(p_body, 'name', 40, 'Academic year', true);
  v_start date := nexora_admin.j_date(p_body, 'starts_on', 'Start date', true);
  v_end date := nexora_admin.j_date(p_body, 'ends_on', 'End date', true);
  v_current boolean := nexora_admin.j_bool(p_body, 'is_current');
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if length(v_name) < 2 then perform nexora_admin.fail('Name the academic year, for example 2026-27.'); end if;
  if v_end <= v_start then perform nexora_admin.fail('The academic year must end after it starts.'); end if;
  if exists (select 1 from nexora_admin.academic_years where id is distinct from v_id and starts_on < v_end and ends_on > v_start) then
    perform nexora_admin.fail('These dates overlap another academic year.', 'conflict');
  end if;
  if v_current then update nexora_admin.academic_years set is_current = false where is_current and id is distinct from v_id; end if;
  if v_id is null then
    insert into nexora_admin.academic_years (name, starts_on, ends_on, is_current) values (v_name, v_start, v_end, v_current) returning id into v_id;
  else
    update nexora_admin.academic_years set name = v_name, starts_on = v_start, ends_on = v_end, is_current = v_current where id = v_id;
    if not found then perform nexora_admin.fail('Academic year not found.', 'not_found'); end if;
  end if;
  if v_current then
    insert into nexora_admin.settings (key, value, updated_at, updated_by)
    values ('academic_year', jsonb_build_object('name', v_name, 'starts_on', v_start, 'ends_on', v_end), now(), (p_ctx ->> 'account_id')::uuid)
    on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by;
  end if;
  perform nexora_admin.audit(p_ctx, 'settings.academic_year', 'academic_year', v_id::text,
    format('Saved academic year %s (%s to %s)%s', v_name, v_start, v_end, case when v_current then ', current' else '' end));
  return jsonb_build_object('ok', true, 'id', v_id);
exception when unique_violation then
  perform nexora_admin.fail(format('Academic year %s already exists.', v_name), 'conflict');
  return null;
end $$;

create or replace function nexora_admin.a_year_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Academic year');
  v_name text;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  delete from nexora_admin.academic_years where id = v_id and not is_current returning name into v_name;
  if v_name is null then perform nexora_admin.fail('The current academic year cannot be removed (make another year current first).', 'conflict'); end if;
  perform nexora_admin.audit(p_ctx, 'settings.academic_year_delete', 'academic_year', v_id::text, 'Removed academic year ' || v_name);
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Examinations (public.nexora_exams: the students' exam page reads them)
-- ===========================================================================
create or replace function nexora_admin.a_exams_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'reports');
  return jsonb_build_object('exams', nexora_admin.rows($q$
    select e.id, e.title, e.subject, e.instructions, e.starts_at, e.duration_minutes, e.status, e.class_names, e.max_marks, e.results_status,
           e.results_published_at, e.academic_year, e.created_by_role, e.created_at,
           (select count(*) from public.nexora_exam_targets t where t.exam_id = e.id)::int as students,
           (select count(*) from public.student_marks m join public.nexora_exam_targets t on t.student_id = m.student_id and t.exam_id = e.id
             where lower(m.exam_name) = lower(e.title) and lower(m.subject) = lower(e.subject))::int as marks_entered
    from public.nexora_exams e
    where ($1 = '' or e.title ilike '%' || $1 || '%' or e.subject ilike '%' || $1 || '%')
      and ($2 = '' or e.status = $2 or ($2 = 'held' and e.results_status = 'pending'))
      and ($3 = '' or $3 = any (e.class_names))
    order by e.starts_at desc limit 1000 $q$,
    coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), ''), coalesce(nexora_admin.j_text(p_body, 'status', 20, 'Status'), ''),
    coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '')));
end $$;

-- Every active student of the exam's classes is a target; others are removed.
create or replace function nexora_admin.sync_exam_targets(p_exam uuid, p_classes text[])
returns integer language plpgsql as $$
declare v_n int;
begin
  delete from public.nexora_exam_targets t using public.students s
  where t.exam_id = p_exam and s.id = t.student_id and not s.class_name = any (p_classes);
  insert into public.nexora_exam_targets (exam_id, student_id, assigned_by)
  select p_exam, s.id, nexora_admin.principal_user_id() from public.students s
  where s.archived_at is null and s.class_name = any (p_classes)
  on conflict (exam_id, student_id) do nothing;
  select count(*) into v_n from public.nexora_exam_targets where exam_id = p_exam;
  return v_n;
end $$;

-- An announcement from the principal to students and parents of some classes.
create or replace function nexora_admin.post_announcement(p_ctx jsonb, p_title text, p_body text, p_classes text[], p_audience text[] default array['students', 'parents'])
returns bigint language plpgsql as $$
declare v_id bigint;
begin
  insert into public.announcements (title, body, audience, class_names, pinned, published, publish_at, created_by_name)
  values (left(p_title, 160), left(p_body, 5000), p_audience, p_classes, false, true, now(), p_ctx ->> 'name') returning id into v_id;
  perform nexora_admin.audit(p_ctx, 'announcement.publish', 'announcement', v_id::text, 'Published: ' || left(p_title, 160));
  return v_id;
end $$;

-- Body: id?, title, subject, class_names[], starts_at, duration_minutes,
-- max_marks, instructions, academic_year, status (draft | published), announce.
create or replace function nexora_admin.a_exam_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Exam') end;
  v_title text := nexora_admin.j_text(p_body, 'title', 160, 'Exam name', true);
  v_subject text := (nexora_admin.j_subjects(jsonb_build_object('s', p_body -> 'subject'), 's', 1))[1];
  v_classes text[] := nexora_admin.j_classes(p_body, 'class_names');
  v_start timestamptz := nexora_admin.j_time(p_body, 'starts_at', 'Date and time');
  v_minutes int := case when coalesce(p_body ->> 'duration_minutes', '') ~ '^[0-9]{1,3}$' then (p_body ->> 'duration_minutes')::int end;
  v_max numeric := nexora_admin.j_numeric(p_body, 'max_marks', 'Maximum marks');
  v_notes text := coalesce(nexora_admin.j_long(p_body, 'instructions', 4000, 'Instructions'), '');
  v_year text := nexora_admin.j_text(p_body, 'academic_year', 40, 'Academic year');
  v_status text := coalesce(nullif(p_body ->> 'status', ''), 'draft');
  v_before public.nexora_exams;
  v_clash record;
  v_targets int;
begin
  perform nexora_admin.need(p_ctx, 'students');
  if v_subject is null then perform nexora_admin.fail('Choose the subject.'); end if;
  if cardinality(v_classes) = 0 then perform nexora_admin.fail('Choose at least one class.'); end if;
  if v_start is null then perform nexora_admin.fail('Choose the date and time.'); end if;
  if v_minutes is null or v_minutes not between 5 and 600 then perform nexora_admin.fail('The duration is 5 to 600 minutes.'); end if;
  if v_max <= 0 or v_max > 1000 then perform nexora_admin.fail('Maximum marks must be between 0.01 and 1000.'); end if;
  if v_status not in ('draft', 'published') then perform nexora_admin.fail('Save the exam as a draft or publish it.'); end if;
  if v_id is not null then
    select * into v_before from public.nexora_exams where id = v_id for update;
    if v_before.id is null then perform nexora_admin.fail('Exam not found.', 'not_found'); end if;
  elsif v_start < now() - interval '1 day' then
    perform nexora_admin.fail('The exam date is in the past.');
  end if;
  -- The same exam twice for a class.
  select e.title, e.subject, e.starts_at into v_clash from public.nexora_exams e
  where e.id is distinct from v_id and e.status <> 'cancelled' and lower(e.title) = lower(v_title) and lower(e.subject) = lower(v_subject)
    and (e.class_names is null or e.class_names && v_classes) limit 1;
  if v_clash.title is not null then
    perform nexora_admin.fail(format('%s – %s already exists for one of these classes. Edit that exam instead.', v_clash.title, v_clash.subject), 'duplicate_exam');
  end if;
  -- Two exams at the same time for one class.
  select e.title, e.subject, e.starts_at, x as class_name into v_clash from public.nexora_exams e, unnest(e.class_names) x
  where e.id is distinct from v_id and e.status <> 'cancelled' and x = any (v_classes)
    and e.starts_at < v_start + make_interval(mins => v_minutes) and v_start < e.starts_at + make_interval(mins => e.duration_minutes) limit 1;
  if v_clash.title is not null then
    perform nexora_admin.fail(format('%s already has %s – %s at that time.', v_clash.class_name, v_clash.title, v_clash.subject), 'conflict');
  end if;

  if v_id is null then
    insert into public.nexora_exams (title, subject, instructions, starts_at, duration_minutes, status, created_by, created_by_role,
                                     class_names, max_marks, results_status, academic_year)
    values (v_title, v_subject, v_notes, v_start, v_minutes, v_status, nexora_admin.principal_user_id(), 'principal', v_classes, v_max, 'pending', v_year)
    returning id into v_id;
    perform nexora_admin.audit(p_ctx, 'exam.create', 'exam', v_id::text, format('Created exam %s – %s for %s on %s', v_title, v_subject,
      array_to_string(v_classes, ', '), to_char(v_start at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI')), jsonb_build_object('status', v_status, 'max_marks', v_max));
  else
    update public.nexora_exams set title = v_title, subject = v_subject, instructions = v_notes, starts_at = v_start, duration_minutes = v_minutes,
      status = v_status, class_names = v_classes, max_marks = v_max, academic_year = v_year,
      results_status = case when results_status = 'not_applicable' then 'pending' else results_status end
    where id = v_id;
    perform nexora_admin.audit(p_ctx, 'exam.update', 'exam', v_id::text, format('Updated exam %s – %s', v_title, v_subject),
      nexora_admin.diff(to_jsonb(v_before) - 'created_at', (select to_jsonb(e) - 'created_at' from public.nexora_exams e where e.id = v_id)));
  end if;
  v_targets := nexora_admin.sync_exam_targets(v_id, v_classes);
  if v_status = 'published' and nexora_admin.j_bool(p_body, 'announce') then
    perform nexora_admin.post_announcement(p_ctx, format('Exam: %s – %s', v_title, v_subject),
      format('%s – %s is scheduled for %s (%s minutes, maximum %s marks).%s', v_title, v_subject,
        to_char(v_start at time zone 'Asia/Kolkata', 'FMDay, DD Mon YYYY "at" HH24:MI'), v_minutes, v_max,
        case when v_notes <> '' then E'\n\n' || v_notes else '' end), v_classes);
  end if;
  return jsonb_build_object('ok', true, 'id', v_id, 'students', v_targets);
end $$;

create or replace function nexora_admin.a_exam_status(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Exam');
  v_status text := p_body ->> 'status';
  v public.nexora_exams;
begin
  perform nexora_admin.need(p_ctx, 'students');
  if v_status is null or v_status not in ('draft', 'published', 'cancelled') then perform nexora_admin.fail('Choose draft, published or cancelled.'); end if;
  update public.nexora_exams set status = v_status where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Exam not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'exam.' || case v_status when 'published' then 'publish' when 'cancelled' then 'cancel' else 'unpublish' end, 'exam', v_id::text,
    format('%s exam %s – %s', case v_status when 'published' then 'Published' when 'cancelled' then 'Cancelled' else 'Moved to draft:' end, v.title, v.subject));
  if v_status in ('published', 'cancelled') and nexora_admin.j_bool(p_body, 'announce') and v.class_names is not null then
    perform nexora_admin.post_announcement(p_ctx,
      format('%s: %s – %s', case when v_status = 'published' then 'Exam' else 'Exam cancelled' end, v.title, v.subject),
      case when v_status = 'published'
        then format('%s – %s is scheduled for %s (%s minutes).', v.title, v.subject, to_char(v.starts_at at time zone 'Asia/Kolkata', 'FMDay, DD Mon YYYY "at" HH24:MI'), v.duration_minutes)
        else format('%s – %s planned for %s has been cancelled.', v.title, v.subject, to_char(v.starts_at at time zone 'Asia/Kolkata', 'DD Mon YYYY')) end,
      v.class_names);
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_exam_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Exam');
  v public.nexora_exams;
begin
  perform nexora_admin.need(p_ctx, 'students');
  perform nexora_admin.need_step_up(p_ctx);
  delete from public.nexora_exams where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Exam not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'exam.delete', 'exam', v_id::text, format('Deleted exam %s – %s (entered marks are kept)', v.title, v.subject), to_jsonb(v));
  return jsonb_build_object('ok', true);
end $$;

create or replace function nexora_admin.a_exam_results(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Exam');
  v public.nexora_exams;
  v_rows jsonb;
begin
  perform nexora_admin.need(p_ctx, 'reports');
  select * into v from public.nexora_exams where id = v_id;
  if v.id is null then perform nexora_admin.fail('Exam not found.', 'not_found'); end if;
  v_rows := nexora_admin.rows($q$
    select s.id as student_id, s.student_code, s.student_name, s.class_name, m.id as mark_id, m.marks_obtained, m.marks_total,
           round(100.0 * m.marks_obtained / nullif(m.marks_total, 0), 1) as percent, m.teacher_note
    from public.nexora_exam_targets t join public.students s on s.id = t.student_id
    left join lateral (select * from public.student_marks m where m.student_id = s.id and lower(m.exam_name) = lower($2) and lower(m.subject) = lower($3)
                       order by m.created_at desc limit 1) m on true
    where t.exam_id = $1::uuid order by s.class_name, s.student_name $q$, v_id::text, v.title, v.subject);
  return jsonb_build_object('exam', to_jsonb(v), 'results', v_rows,
    'stats', (select jsonb_build_object('students', count(*), 'entered', count(*) filter (where r ->> 'percent' is not null),
        'average', round(avg((r ->> 'percent')::numeric), 1), 'highest', max((r ->> 'percent')::numeric), 'lowest', min((r ->> 'percent')::numeric),
        'passed', count(*) filter (where (r ->> 'percent')::numeric >= 40))
      from jsonb_array_elements(v_rows) r));
end $$;

-- Body: id, marks: [{ student_id, marks_obtained (null clears), teacher_note? }], assessed_on?
create or replace function nexora_admin.a_exam_marks_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Exam');
  v public.nexora_exams;
  v_on date := coalesce(nexora_admin.j_date(p_body, 'assessed_on', 'Date'), nexora_admin.school_today());
  v_item jsonb;
  v_student bigint;
  v_got numeric;
  v_mark public.student_marks;
  v_changes jsonb := '[]';
  v_saved int := 0;
  v_cleared int := 0;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select * into v from public.nexora_exams where id = v_id for update;
  if v.id is null then perform nexora_admin.fail('Exam not found.', 'not_found'); end if;
  if v.max_marks is null then perform nexora_admin.fail('Set the maximum marks of this exam first.'); end if;
  if jsonb_typeof(p_body -> 'marks') <> 'array' or jsonb_array_length(p_body -> 'marks') = 0 then perform nexora_admin.fail('There are no marks to save.'); end if;
  if jsonb_array_length(p_body -> 'marks') > 2000 then perform nexora_admin.fail('Save at most 2000 marks at a time.'); end if;
  for v_item in select * from jsonb_array_elements(p_body -> 'marks') loop
    v_student := nexora_admin.j_id(v_item, 'student_id', 'Student');
    if not exists (select 1 from public.nexora_exam_targets where exam_id = v_id and student_id = v_student) then
      perform nexora_admin.fail('One of the students does not take this exam. Reload the page and try again.');
    end if;
    v_got := nexora_admin.j_numeric(v_item, 'marks_obtained', 'Marks', false);
    if v_got is not null and v_got > v.max_marks then
      perform nexora_admin.fail(format('%s is more than the maximum of %s (%s).', v_got, v.max_marks,
        (select student_name from public.students where id = v_student)));
    end if;
    select * into v_mark from public.student_marks m where m.student_id = v_student and lower(m.exam_name) = lower(v.title) and lower(m.subject) = lower(v.subject)
    order by m.created_at desc limit 1 for update;
    if v_got is null then
      if v_mark.id is not null then
        delete from public.student_marks where id = v_mark.id;
        v_cleared := v_cleared + 1;
        v_changes := v_changes || jsonb_build_object('student_id', v_student, 'from', v_mark.marks_obtained, 'to', null);
      end if;
    elsif v_mark.id is null then
      insert into public.student_marks (student_id, exam_name, subject, marks_obtained, marks_total, assessed_on, teacher_note, created_by)
      values (v_student, v.title, v.subject, v_got, v.max_marks, v_on, nexora_admin.j_text(v_item, 'teacher_note', 500, 'Note'), nexora_admin.principal_user_id());
      v_saved := v_saved + 1;
      v_changes := v_changes || jsonb_build_object('student_id', v_student, 'from', null, 'to', v_got);
    elsif v_mark.marks_obtained is distinct from v_got or v_mark.marks_total is distinct from v.max_marks then
      update public.student_marks set marks_obtained = v_got, marks_total = v.max_marks, teacher_note = coalesce(nexora_admin.j_text(v_item, 'teacher_note', 500, 'Note'), teacher_note)
      where id = v_mark.id;
      v_saved := v_saved + 1;
      v_changes := v_changes || jsonb_build_object('student_id', v_student, 'from', v_mark.marks_obtained, 'to', v_got);
    end if;
  end loop;
  if jsonb_array_length(v_changes) > 0 then
    perform nexora_admin.audit(p_ctx, 'marks.update', 'exam', v_id::text, format('Marks for %s – %s: %s saved, %s cleared', v.title, v.subject, v_saved, v_cleared),
      jsonb_build_object('changes', v_changes));
  end if;
  return jsonb_build_object('ok', true, 'saved', v_saved, 'cleared', v_cleared);
end $$;

-- Publish (or hold again) an exam's results. Publishing returns who to notify.
create or replace function nexora_admin.a_exam_results_publish(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Exam');
  v_publish boolean := nexora_admin.j_bool(p_body, 'publish');
  v public.nexora_exams;
  v_codes jsonb;
begin
  perform nexora_admin.need(p_ctx, 'students');
  update public.nexora_exams set results_status = case when v_publish then 'published' else 'pending' end,
    results_published_at = case when v_publish then now() end
  where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Exam not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, case when v_publish then 'exam.results_publish' else 'exam.results_hold' end, 'exam', v_id::text,
    format('%s the results of %s – %s', case when v_publish then 'Published' else 'Held back' end, v.title, v.subject));
  if not v_publish then return jsonb_build_object('ok', true); end if;
  select coalesce(jsonb_agg(s.student_code), '[]') into v_codes from public.nexora_exam_targets t join public.students s on s.id = t.student_id
  where t.exam_id = v_id and exists (select 1 from public.student_marks m where m.student_id = s.id and lower(m.exam_name) = lower(v.title) and lower(m.subject) = lower(v.subject));
  return jsonb_build_object('ok', true, 'push', jsonb_build_object('roles', jsonb_build_array('student', 'parent'), 'codes', v_codes,
    'title', '📈 Results published', 'body', format('Results for %s – %s are now available.', v.title, v.subject), 'url_student', 'marks.html', 'url_parent', 'parent.html',
    'notification_id', nexora_admin.log_notification(p_ctx, 'Results published', format('Results for %s – %s are now available.', v.title, v.subject),
      array['students', 'parents'], 'STUDENTS:' || jsonb_array_length(v_codes))));
end $$;

-- ===========================================================================
-- Timetable
-- ===========================================================================
create or replace function nexora_admin.a_timetable_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_teacher text := coalesce(p_body ->> 'teacher_id', '');
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if v_teacher <> '' then perform nexora_admin.j_uuid(p_body, 'teacher_id', 'Teacher'); end if;
  return jsonb_build_object(
    'periods', nexora_admin.rows($q$
      select p.id, p.day_of_week, p.start_time, p.end_time, p.title, p.subject, p.period_type, p.class_name, p.teacher_id, t.full_name as teacher_name,
             p.room, p.note, p.published, p.updated_at
      from public.pulse_timetable p left join nexora_admin.teachers t on t.id = p.teacher_id
      where ($1 = '' or p.class_name = $1 or ($1 <> '' and p.class_name is null and $3 = 'with_school'))
        and ($2 = '' or p.teacher_id = $2::uuid)
      order by array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], p.day_of_week), p.start_time, p.class_name nulls first $q$,
      v_class, v_teacher, coalesce(p_body ->> 'scope', 'with_school')),
    'conflicts', nexora_admin.rows('select * from nexora_admin.timetable_conflicts() order by day_of_week, a_start'),
    'drafts', (select count(*) from public.pulse_timetable where not published));
end $$;

-- Body: id?, day_of_week, start_time, end_time, title, subject, period_type,
-- class_name (empty = whole school), teacher_id, room, note, published.
create or replace function nexora_admin.a_timetable_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Period') end;
  v_day text := p_body ->> 'day_of_week';
  v_start time;
  v_end time;
  v_title text := nexora_admin.j_text(p_body, 'title', 80, 'Title', true);
  v_subject text := (nexora_admin.j_subjects(jsonb_build_object('s', p_body -> 'subject'), 's', 1))[1];
  v_type text := coalesce(nullif(p_body ->> 'period_type', ''), 'class');
  v_class text := (nexora_admin.j_classes(jsonb_build_object('c', p_body -> 'class_name'), 'c', 1))[1];
  v_teacher uuid := case when coalesce(p_body ->> 'teacher_id', '') <> '' then nexora_admin.j_uuid(p_body, 'teacher_id', 'Teacher') end;
  v_room text := coalesce(nexora_admin.j_text(p_body, 'room', 50, 'Room'), '');
  v_note text := coalesce(nexora_admin.j_text(p_body, 'note', 140, 'Note'), '');
  v_published boolean := coalesce((p_body ->> 'published')::boolean, true);
  v_clash record;
  v_tname text;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if v_day is null or v_day not in ('Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday') then perform nexora_admin.fail('Choose the day.'); end if;
  if v_type not in ('class', 'study', 'break', 'other') then perform nexora_admin.fail('Choose the period type.'); end if;
  if coalesce(p_body ->> 'start_time', '') !~ '^([01]\d|2[0-3]):[0-5]\d(:00)?$' or coalesce(p_body ->> 'end_time', '') !~ '^([01]\d|2[0-3]):[0-5]\d(:00)?$' then
    perform nexora_admin.fail('Times look like 09:30.');
  end if;
  v_start := (p_body ->> 'start_time')::time;
  v_end := (p_body ->> 'end_time')::time;
  if v_end <= v_start then perform nexora_admin.fail('The period must end after it starts.'); end if;
  if v_teacher is not null then
    select full_name into v_tname from nexora_admin.teachers where id = v_teacher;
    if v_tname is null then perform nexora_admin.fail('That teacher no longer exists.', 'not_found'); end if;
    select p.title, p.class_name, p.start_time, p.end_time into v_clash from public.pulse_timetable p
    where p.teacher_id = v_teacher and p.day_of_week = v_day and p.id is distinct from v_id and p.start_time < v_end and v_start < p.end_time limit 1;
    if v_clash.title is not null then
      perform nexora_admin.fail(format('Teacher conflict: %s already teaches %s%s on %s %s–%s.', v_tname, v_clash.title,
        coalesce(' (' || v_clash.class_name || ')', ''), v_day, to_char(v_clash.start_time, 'HH24:MI'), to_char(v_clash.end_time, 'HH24:MI')), 'conflict');
    end if;
  end if;
  if v_class is not null then
    select p.title, p.start_time, p.end_time into v_clash from public.pulse_timetable p
    where p.class_name = v_class and p.day_of_week = v_day and p.id is distinct from v_id and p.start_time < v_end and v_start < p.end_time limit 1;
    if v_clash.title is not null then
      perform nexora_admin.fail(format('Class conflict: %s already has %s on %s %s–%s.', v_class, v_clash.title, v_day,
        to_char(v_clash.start_time, 'HH24:MI'), to_char(v_clash.end_time, 'HH24:MI')), 'conflict');
    end if;
  end if;
  if v_id is null then
    insert into public.pulse_timetable (day_of_week, period_type, title, start_time, end_time, room, note, updated_by, class_name, teacher_id, subject, published)
    values (v_day, v_type, v_title, v_start, v_end, v_room, v_note, nexora_admin.principal_user_id(), v_class, v_teacher, v_subject, v_published) returning id into v_id;
  else
    update public.pulse_timetable set day_of_week = v_day, period_type = v_type, title = v_title, start_time = v_start, end_time = v_end, room = v_room,
      note = v_note, updated_by = nexora_admin.principal_user_id(), class_name = v_class, teacher_id = v_teacher, subject = v_subject,
      published = v_published, updated_at = now() where id = v_id;
    if not found then perform nexora_admin.fail('Period not found.', 'not_found'); end if;
  end if;
  perform nexora_admin.audit(p_ctx, 'timetable.save', 'timetable', v_id::text, format('%s %s–%s %s%s%s%s', v_day, to_char(v_start, 'HH24:MI'), to_char(v_end, 'HH24:MI'),
    v_title, coalesce(' · ' || v_class, ' · whole school'), coalesce(' · ' || v_tname, ''), case when v_published then '' else ' (draft)' end));
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function nexora_admin.a_timetable_delete(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Period');
  v public.pulse_timetable;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  delete from public.pulse_timetable where id = v_id returning * into v;
  if v.id is null then perform nexora_admin.fail('Period not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'timetable.delete', 'timetable', v_id::text, format('Removed %s %s %s%s', v.day_of_week, to_char(v.start_time, 'HH24:MI'), v.title,
    coalesce(' · ' || v.class_name, '')), to_jsonb(v));
  return jsonb_build_object('ok', true);
end $$;

-- Publishes draft periods (all, or one class's) and optionally tells them.
create or replace function nexora_admin.a_timetable_publish(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_class text := nexora_admin.j_text(p_body, 'class_name', 60, 'Class');
  v_n int;
  v_classes text[];
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if exists (select 1 from nexora_admin.timetable_conflicts()) then
    perform nexora_admin.fail('Resolve the timetable conflicts before publishing.', 'conflict');
  end if;
  select array_agg(distinct class_name) filter (where class_name is not null) into v_classes from public.pulse_timetable
  where not published and (v_class is null or class_name = v_class);
  update public.pulse_timetable set published = true, updated_at = now() where not published and (v_class is null or class_name = v_class);
  get diagnostics v_n = row_count;
  if v_n = 0 then perform nexora_admin.fail('There are no draft periods to publish.'); end if;
  perform nexora_admin.audit(p_ctx, 'timetable.publish', 'timetable', v_class, format('Published %s%s', nexora_admin.plural(v_n, 'timetable period', 'timetable periods'),
    coalesce(' for ' || v_class, '')));
  if nexora_admin.j_bool(p_body, 'announce') then
    perform nexora_admin.post_announcement(p_ctx, 'Timetable updated', 'The timetable has been updated. Open Timetable to see the latest periods.',
      case when v_class is not null then array[v_class] else v_classes end, array['students', 'parents', 'teachers']);
  end if;
  return jsonb_build_object('ok', true, 'published', v_n);
end $$;

-- ===========================================================================
-- Announcements (a_announcement_delete is kept)
-- ===========================================================================
create or replace function nexora_admin.a_announcements_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'content');
  return jsonb_build_object('announcements', nexora_admin.rows($q$
    select a.*, case when not a.published and a.withdrawn_at is not null then 'withdrawn' when not a.published then 'draft'
                     when a.expires_at is not null and a.expires_at <= now() then 'expired' when a.publish_at > now() then 'scheduled' else 'live' end as state,
           (select jsonb_agg(jsonb_build_object('id', s.id, 'student_name', s.student_name, 'student_code', s.student_code, 'class_name', s.class_name))
              from public.students s where s.student_code = any (a.student_codes)) as students
    from public.announcements a order by a.pinned desc, a.created_at desc limit 500 $q$),
    'history', nexora_admin.rows($q$ select n.id, n.title, n.audience, n.target, n.devices, n.sent, n.status, n.created_at
      from nexora_admin.notifications n order by n.created_at desc limit 50 $q$),
    'devices', nexora_admin.rows('select role, count(*)::int as devices from public.push_subscriptions group by role order by role'));
end $$;

-- Body: id?, title, body, audience[], target (all | classes | students),
-- class_names[], student_ids[], pinned, published, publish_at, expires_at.
-- Returns a push plan when the announcement is live now.
create or replace function nexora_admin.a_announcement_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_title text := nexora_admin.j_text(p_body, 'title', 160, 'Title', true);
  v_text text := nexora_admin.j_long(p_body, 'body', 5000, 'Message');
  v_audience text[] := nexora_admin.j_audience(p_body);
  v_target text := coalesce(nullif(p_body ->> 'target', ''), 'all');
  v_classes text[];
  v_codes text[];
  v_at timestamptz := nexora_admin.j_time(p_body, 'publish_at', 'Publish from');
  v_until timestamptz := nexora_admin.j_time(p_body, 'expires_at', 'Show until');
  v_published boolean := nexora_admin.j_bool(p_body, 'published');
  v_pinned boolean := nexora_admin.j_bool(p_body, 'pinned');
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Announcement') end;
  v_before public.announcements;
  v_after public.announcements;
  v_push_codes jsonb;
  v_roles jsonb := '[]';
begin
  perform nexora_admin.need(p_ctx, 'content');
  if v_text is null then perform nexora_admin.fail('Write the announcement.'); end if;
  if v_until is not null and v_until <= coalesce(v_at, now()) then perform nexora_admin.fail('The expiry must be after the publish time.'); end if;
  if v_target = 'classes' then
    v_classes := nexora_admin.j_classes(p_body, 'class_names');
    if cardinality(v_classes) = 0 then perform nexora_admin.fail('Choose at least one class.'); end if;
  elsif v_target = 'students' then
    if jsonb_typeof(p_body -> 'student_ids') <> 'array' or jsonb_array_length(p_body -> 'student_ids') = 0 then perform nexora_admin.fail('Choose at least one student.'); end if;
    if jsonb_array_length(p_body -> 'student_ids') > 500 then perform nexora_admin.fail('Choose at most 500 students.'); end if;
    if exists (select 1 from jsonb_array_elements_text(p_body -> 'student_ids') x where x !~ '^[0-9]{1,15}$') then perform nexora_admin.fail('The student list is not valid.'); end if;
    select array_agg(distinct student_code) into v_codes from public.students where id in (select x::bigint from jsonb_array_elements_text(p_body -> 'student_ids') x);
    if v_codes is null then perform nexora_admin.fail('Those students were not found.', 'not_found'); end if;
    if v_audience <@ array['teachers'] then perform nexora_admin.fail('A message to chosen students goes to students and/or their parents.'); end if;
  elsif v_target <> 'all' then
    perform nexora_admin.fail('Send to everyone, chosen classes or chosen students.');
  end if;

  if v_id is not null then
    select * into v_before from public.announcements where id = v_id for update;
    if v_before.id is null then perform nexora_admin.fail('Announcement not found.', 'not_found'); end if;
    update public.announcements set title = v_title, body = v_text, audience = v_audience, class_name = null, class_names = v_classes, student_codes = v_codes,
      pinned = v_pinned, published = v_published, publish_at = coalesce(v_at, case when v_published and not v_before.published then now() else publish_at end),
      expires_at = v_until, withdrawn_at = case when v_published then null else withdrawn_at end, updated_at = now()
    where id = v_id returning * into v_after;
  else
    insert into public.announcements (title, body, audience, class_name, class_names, student_codes, pinned, published, publish_at, expires_at, created_by_name)
    values (v_title, v_text, v_audience, null, v_classes, v_codes, v_pinned, v_published, coalesce(v_at, now()), v_until, p_ctx ->> 'name') returning * into v_after;
  end if;
  perform nexora_admin.audit(p_ctx,
    case when not v_published then 'announcement.draft' when v_after.publish_at > now() then 'announcement.schedule' else 'announcement.publish' end,
    'announcement', v_after.id::text,
    case when not v_published then 'Saved draft: ' when v_after.publish_at > now() then 'Scheduled: ' else 'Published: ' end || v_title,
    jsonb_build_object('audience', v_audience, 'classes', v_classes, 'students', cardinality(v_codes), 'publish_at', v_after.publish_at, 'expires_at', v_until));

  -- Phone notification: now if live, at the publish time if scheduled
  -- (nexora_admin.announcement_push, 20261206120200).
  return nexora_admin.announcement_push(p_ctx, p_body, jsonb_build_object('ok', true, 'id', v_after.id));
end $$;

create or replace function nexora_admin.a_announcement_withdraw(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Announcement');
  v_title text;
begin
  perform nexora_admin.need(p_ctx, 'content');
  update public.announcements set published = false, withdrawn_at = now(), updated_at = now() where id = v_id and published returning title into v_title;
  if v_title is null then perform nexora_admin.fail('Announcement not found, or not published.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'announcement.withdraw', 'announcement', v_id::text, 'Withdrew: ' || v_title);
  return jsonb_build_object('ok', true);
end $$;

-- ===========================================================================
-- Reports. Body: kind, from, to, class_name, exam_id.
-- ===========================================================================
create or replace function nexora_admin.a_report(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_kind text := p_body ->> 'kind';
  v_from text := coalesce(nexora_admin.j_date(p_body, 'from', 'Start date'), nexora_admin.school_today() - 29)::text;
  v_to text := coalesce(nexora_admin.j_date(p_body, 'to', 'End date'), nexora_admin.school_today())::text;
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_exam text := coalesce(p_body ->> 'exam_id', '');
  v_sql text;
begin
  perform nexora_admin.need(p_ctx, 'reports');
  if v_to::date < v_from::date then perform nexora_admin.fail('The end date is before the start date.'); end if;
  if v_to::date - v_from::date > 800 then perform nexora_admin.fail('Choose a period of at most two years.'); end if;
  if v_exam <> '' then perform nexora_admin.j_uuid(p_body, 'exam_id', 'Exam'); end if;
  -- $1 from, $2 to, $3 class, $4 exam id
  v_sql := case v_kind
    when 'attendance_register' then $q$
      select r.attendance_date::text as date, s.class_name, s.student_code, s.student_name, r.status, r.is_late as late, r.source,
             to_char(r.scanned_at at time zone 'Asia/Kolkata', 'HH24:MI') as tap_time, r.device_id as reader,
             case when r.corrected_at is not null then 'Corrected by ' || r.corrected_by end as correction
      from public.attendance_records r join public.students s on s.student_code = r.student_code
      where r.attendance_date between $1::date and $2::date and ($3 = '' or s.class_name = $3)
      order by r.attendance_date desc, s.class_name, s.student_name limit 20000 $q$
    when 'attendance_daily' then $q$
      select s.class_name, s.student_code, s.student_name, coalesce(r.status, 'Not marked') as status, coalesce(r.is_late, false) as late, r.source,
             to_char(r.scanned_at at time zone 'Asia/Kolkata', 'HH24:MI') as tap_time
      from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date = $2::date
      where s.archived_at is null and ($3 = '' or s.class_name = $3) order by s.class_name, s.student_name $q$
    when 'attendance_students' then $q$
      select s.class_name, s.student_code, s.student_name, count(r.id)::int as days_recorded,
             count(r.id) filter (where r.status = 'Present')::int as present, count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late,
             count(r.id) filter (where r.status = 'Absent')::int as absent, count(r.id) filter (where r.status = 'Leave')::int as leave,
             round(100.0 * count(r.id) filter (where r.status = 'Present') / nullif(count(r.id), 0), 1) as attendance_rate
      from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date between $1::date and $2::date
      where s.archived_at is null and ($3 = '' or s.class_name = $3) group by s.id order by s.class_name, s.student_name $q$
    when 'attendance_classes' then $q$
      select s.class_name, count(distinct s.id)::int as students, count(distinct r.attendance_date)::int as school_days,
             count(r.id) filter (where r.status = 'Present')::int as present, count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late,
             count(r.id) filter (where r.status = 'Absent')::int as absent, count(r.id) filter (where r.status = 'Leave')::int as leave,
             round(100.0 * count(r.id) filter (where r.status = 'Present') / nullif(count(r.id), 0), 1) as attendance_rate
      from public.students s left join public.attendance_records r on r.student_code = s.student_code and r.attendance_date between $1::date and $2::date
      where s.archived_at is null and ($3 = '' or s.class_name = $3) group by s.class_name order by s.class_name $q$
    when 'attendance_days' then $q$
      select d::date::text as date, to_char(d, 'Dy') as day, count(r.id) filter (where r.status = 'Present')::int as present,
             count(r.id) filter (where r.status = 'Present' and r.is_late)::int as late, count(r.id) filter (where r.status = 'Absent')::int as absent,
             count(r.id) filter (where r.status = 'Leave')::int as leave, count(r.id) filter (where r.source = 'rfid')::int as by_rfid,
             round(100.0 * count(r.id) filter (where r.status = 'Present') / nullif(count(r.id), 0), 1) as attendance_rate
      from generate_series($1::date, $2::date, interval '1 day') d
      left join (public.attendance_records r join public.students s on s.student_code = r.student_code and ($3 = '' or s.class_name = $3)) on r.attendance_date = d::date
      group by d order by d $q$
    when 'attendance_months' then $q$
      select to_char(date_trunc('month', r.attendance_date), 'YYYY-MM') as month, s.class_name, count(distinct r.attendance_date)::int as school_days,
             count(*) filter (where r.status = 'Present')::int as present, count(*) filter (where r.status = 'Present' and r.is_late)::int as late,
             count(*) filter (where r.status = 'Absent')::int as absent, count(*) filter (where r.status = 'Leave')::int as leave,
             round(100.0 * count(*) filter (where r.status = 'Present') / nullif(count(*), 0), 1) as attendance_rate
      from public.attendance_records r join public.students s on s.student_code = r.student_code
      where r.attendance_date between $1::date and $2::date and ($3 = '' or s.class_name = $3) group by 1, 2 order by 1 desc, 2 $q$
    when 'class_performance' then $q$
      select s.class_name, count(distinct m.student_id)::int as students_assessed, count(m.id)::int as marks,
             round(avg(100.0 * m.marks_obtained / m.marks_total), 1) as average_percent,
             round(100.0 * count(*) filter (where m.marks_obtained * 100 >= 40 * m.marks_total) / nullif(count(m.id), 0), 1) as pass_rate,
             round(max(100.0 * m.marks_obtained / m.marks_total), 1) as highest, round(min(100.0 * m.marks_obtained / m.marks_total), 1) as lowest
      from public.student_marks m join public.students s on s.id = m.student_id
      where m.assessed_on between $1::date and $2::date and ($3 = '' or s.class_name = $3) group by s.class_name order by s.class_name $q$
    when 'student_performance' then $q$
      select s.class_name, s.student_code, s.student_name, count(m.id)::int as marks, round(avg(100.0 * m.marks_obtained / m.marks_total), 1) as average_percent,
             (array_agg(m.subject order by m.marks_obtained / m.marks_total desc))[1] as strongest_subject,
             (array_agg(m.subject order by m.marks_obtained / m.marks_total))[1] as weakest_subject,
             (select round(100.0 * count(*) filter (where r.status = 'Present') / nullif(count(*), 0), 1) from public.attendance_records r
               where r.student_code = s.student_code and r.attendance_date between $1::date and $2::date) as attendance_rate
      from public.students s join public.student_marks m on m.student_id = s.id and m.assessed_on between $1::date and $2::date
      where s.archived_at is null and ($3 = '' or s.class_name = $3) group by s.id order by s.class_name, average_percent desc $q$
    when 'exam_results' then $q$
      select e.title as exam, e.subject, to_char(e.starts_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as exam_date, s.class_name, s.student_code, s.student_name,
             m.marks_obtained, coalesce(m.marks_total, e.max_marks) as maximum, round(100.0 * m.marks_obtained / nullif(m.marks_total, 0), 1) as percent,
             e.results_status as results
      from public.nexora_exams e join public.nexora_exam_targets t on t.exam_id = e.id join public.students s on s.id = t.student_id
      left join lateral (select * from public.student_marks m where m.student_id = s.id and lower(m.exam_name) = lower(e.title) and lower(m.subject) = lower(e.subject)
                         order by m.created_at desc limit 1) m on true
      where ($4 <> '' and e.id = nullif($4, '')::uuid) or ($4 = '' and e.starts_at::date between $1::date and $2::date and ($3 = '' or s.class_name = $3))
      order by e.starts_at desc, s.class_name, s.student_name limit 20000 $q$
    when 'teacher_activity' then $q$
      select t.teacher_code, t.full_name, t.status, array_to_string(t.subjects, ', ') as subjects, array_to_string(t.classes, ', ') as classes,
             (select count(*) from nexora_admin.teacher_sign_ins l where l.teacher_id = t.id and l.success and l.created_at::date between $1::date and $2::date)::int as sign_ins,
             (select count(distinct (l.created_at at time zone 'Asia/Kolkata')::date) from nexora_admin.teacher_sign_ins l
               where l.teacher_id = t.id and l.success and l.created_at::date between $1::date and $2::date)::int as days_signed_in,
             (select count(*) from public.attendance_records r where r.marked_by = t.auth_user_id and r.attendance_date between $1::date and $2::date)::int as attendance_marked,
             (select count(*) from public.assignments a where a.created_by = t.auth_user_id and a.created_at::date between $1::date and $2::date)::int as assignments_set,
             (select count(*) from public.student_marks m where m.created_by = t.auth_user_id and m.created_at::date between $1::date and $2::date)::int as marks_entered,
             u.last_sign_in_at
      from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id order by t.full_name $q$
    when 'rfid_activity' then $q$
      select e.attendance_date::text as date, e.device_id as reader, count(*)::int as taps,
             count(*) filter (where e.result = 'present_marked')::int as marked_present, count(*) filter (where e.result = 'already_marked')::int as repeat_taps,
             count(*) filter (where e.result = 'unregistered_card')::int as unknown_cards, count(*) filter (where e.result = 'student_unavailable')::int as errors,
             count(*) filter (where e.is_late)::int as late, to_char(min(e.scanned_at) at time zone 'Asia/Kolkata', 'HH24:MI') as first_tap,
             to_char(max(e.scanned_at) at time zone 'Asia/Kolkata', 'HH24:MI') as last_tap
      from public.rfid_scan_events e where e.attendance_date between $1::date and $2::date group by 1, 2 order by 1 desc, 2 $q$
    when 'parent_activity' then $q$
      select s.class_name, s.student_code, s.student_name,
             count(l.id) filter (where l.success)::int as portal_visits, max(l.created_at) filter (where l.success) as last_visit,
             (select count(*) from nexora_admin.parent_messages m where m.student_code = s.student_code and m.created_at::date between $1::date and $2::date)::int as requests,
             not exists (select 1 from nexora_admin.parent_access_blocks b where b.student_id = s.id) as access_allowed
      from public.students s left join nexora_admin.parent_access_log l on l.student_code = s.student_code and l.created_at::date between $1::date and $2::date
      where s.archived_at is null and ($3 = '' or s.class_name = $3) group by s.id order by s.class_name, s.student_name $q$
    when 'school_activity' then $q$
      select created_at, actor_name, action, summary, target_type, target_id from nexora_admin.audit_log
      where created_at::date between $1::date and $2::date order by created_at desc limit 10000 $q$
    when 'corrections' then $q$
      select c.created_at, c.attendance_date::text as date, c.student_code, s.student_name, s.class_name, c.before ->> 'status' as was,
             c.after ->> 'status' as now, c.reason, c.actor_name as corrected_by
      from nexora_admin.attendance_corrections c left join public.students s on s.student_code = c.student_code
      where c.created_at::date between $1::date and $2::date and ($3 = '' or s.class_name = $3) order by c.created_at desc $q$
    when 'students' then $q$
      select s.student_code, s.student_name, s.class_name, s.grade, s.division, s.guardian_name, s.guardian_phone, (s.auth_user_id is not null) as has_login,
             (select c.card_uid from public.student_rfid_cards c where c.student_id = s.id and c.active limit 1) as card_uid,
             case when s.archived_at is not null then 'Archived' else 'Active' end as status
      from public.students s where ($3 = '' or s.class_name = $3) order by s.class_name, s.student_name $q$
    when 'teachers' then $q$
      select t.teacher_code, t.full_name, t.login_code, t.status, t.email, t.phone, array_to_string(t.subjects, ', ') as subjects,
             array_to_string(t.classes, ', ') as classes, t.responsibilities, u.last_sign_in_at
      from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id order by t.full_name $q$
    when 'parents' then $q$
      select p.full_name, p.phone, p.email, p.active, string_agg(s.student_name || ' (' || s.class_name || ')', '; ' order by s.student_name) as children
      from nexora_admin.parents p left join nexora_admin.parent_children pc on pc.parent_id = p.id left join public.students s on s.id = pc.student_id
      group by p.id order by p.full_name $q$
  end;
  if v_sql is null then perform nexora_admin.fail('Unknown report.'); end if;
  perform nexora_admin.audit(p_ctx, 'report.run', 'report', v_kind, format('Ran the %s report (%s to %s%s)', replace(v_kind, '_', ' '), v_from, v_to,
    case when v_class <> '' then ', ' || v_class else '' end));
  return jsonb_build_object('rows', nexora_admin.rows(v_sql, v_from, v_to, v_class, v_exam),
    'columns', nexora_admin.columns_of(v_sql, v_from, v_to, v_class, v_exam), 'from', v_from, 'to', v_to);
end $$;

-- ===========================================================================
-- Settings (school, academic year, portals, notifications, attendance, security)
-- ===========================================================================
create or replace function nexora_admin.a_settings_get(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'settings');
  return (select coalesce(jsonb_object_agg(key, value), '{}') from nexora_admin.settings where key in ('school', 'academic_year', 'portal', 'security', 'notifications'))
    || jsonb_build_object('attendance', (select jsonb_build_object('late_after', to_char(late_after, 'HH24:MI'), 'leaderboard_for_students', leaderboard_for_students)
                                          from public.attendance_settings limit 1));
end $$;

create or replace function nexora_admin.a_settings_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_key text := p_body ->> 'key';
  v jsonb := coalesce(p_body -> 'value', '{}');
  v_value jsonb;
  v_before jsonb := (select value from nexora_admin.settings where key = p_body ->> 'key');
  v_website text;
  v_late text;
begin
  perform nexora_admin.need(p_ctx, 'settings');
  if v_key = 'attendance' then
    v_late := v ->> 'late_after';
    if v_late is null or v_late !~ '^([01]\d|2[0-3]):[0-5]\d$' then perform nexora_admin.fail('Late after must be a time like 08:15.'); end if;
    select jsonb_build_object('late_after', to_char(late_after, 'HH24:MI'), 'leaderboard_for_students', leaderboard_for_students) into v_before from public.attendance_settings limit 1;
    update public.attendance_settings set late_after = v_late::time, leaderboard_for_students = nexora_admin.j_bool(v, 'leaderboard_for_students'), updated_at = now();
    perform nexora_admin.audit(p_ctx, 'settings.attendance', 'settings', 'attendance', 'Changed attendance settings',
      nexora_admin.diff(v_before, jsonb_build_object('late_after', v_late, 'leaderboard_for_students', nexora_admin.j_bool(v, 'leaderboard_for_students'))));
    return jsonb_build_object('ok', true);
  elsif v_key = 'school' then
    v_website := nexora_admin.j_text(v, 'website', 200, 'Website');
    if v_website is not null and v_website !~ '^https://' then perform nexora_admin.fail('The website must start with https://'); end if;
    v_value := jsonb_build_object('name', coalesce(nexora_admin.j_text(v, 'name', 120, 'School name'), ''), 'address', coalesce(nexora_admin.j_text(v, 'address', 300, 'Address'), ''),
      'phone', coalesce(nexora_admin.j_phone(v, 'phone', 'School phone'), ''), 'email', coalesce(nexora_admin.j_email(v, 'email', 'School e-mail'), ''),
      'website', coalesce(v_website, ''), 'principal_name', coalesce(nexora_admin.j_text(v, 'principal_name', 120, 'Principal name'), ''),
      'motto', coalesce(nexora_admin.j_text(v, 'motto', 160, 'Motto'), ''));
  elsif v_key = 'portal' then
    v_value := jsonb_build_object('student_portal', nexora_admin.j_bool(v, 'student_portal'), 'teacher_portal', nexora_admin.j_bool(v, 'teacher_portal'),
      'parent_code_access', nexora_admin.j_bool(v, 'parent_code_access'), 'parent_show_attendance', nexora_admin.j_bool(v, 'parent_show_attendance'),
      'parent_show_homework', nexora_admin.j_bool(v, 'parent_show_homework'), 'parent_show_timetable', nexora_admin.j_bool(v, 'parent_show_timetable'),
      'parent_show_teacher_notes', nexora_admin.j_bool(v, 'parent_show_teacher_notes'));
    if not (v_value ->> 'teacher_portal')::boolean or not (v_value ->> 'student_portal')::boolean then perform nexora_admin.need_step_up(p_ctx); end if;
  elsif v_key = 'notifications' then
    v_value := jsonb_build_object('homework', nexora_admin.j_bool(v, 'homework'), 'attendance', nexora_admin.j_bool(v, 'attendance'),
      'marks', nexora_admin.j_bool(v, 'marks'), 'announcements', nexora_admin.j_bool(v, 'announcements'));
  elsif v_key = 'security' then
    perform nexora_admin.need_step_up(p_ctx);
    if (v ->> 'session_idle_minutes') !~ '^\d+$' or (v ->> 'session_idle_minutes')::int not between 5 and 240 then perform nexora_admin.fail('Idle timeout must be a whole number from 5 to 240.'); end if;
    if (v ->> 'session_max_hours') !~ '^\d+$' or (v ->> 'session_max_hours')::int not between 1 and 24 then perform nexora_admin.fail('Session length must be a whole number from 1 to 24.'); end if;
    if (v ->> 'lockout_threshold') !~ '^\d+$' or (v ->> 'lockout_threshold')::int not between 3 and 20 then perform nexora_admin.fail('Lockout threshold must be a whole number from 3 to 20.'); end if;
    if (v ->> 'lockout_minutes') !~ '^\d+$' or (v ->> 'lockout_minutes')::int not between 5 and 1440 then perform nexora_admin.fail('Lockout duration must be a whole number from 5 to 1440.'); end if;
    if (v ->> 'step_up_minutes') !~ '^\d+$' or (v ->> 'step_up_minutes')::int not between 1 and 30 then perform nexora_admin.fail('Confirmation window must be a whole number from 1 to 30.'); end if;
    v_value := jsonb_build_object('session_idle_minutes', (v ->> 'session_idle_minutes')::int, 'session_max_hours', (v ->> 'session_max_hours')::int,
      'lockout_threshold', (v ->> 'lockout_threshold')::int, 'lockout_minutes', (v ->> 'lockout_minutes')::int, 'step_up_minutes', (v ->> 'step_up_minutes')::int);
  elsif v_key = 'academic_year' then
    perform nexora_admin.fail('Manage academic years under Academics → Academic years.');
  else
    perform nexora_admin.fail('Unknown setting.');
  end if;
  insert into nexora_admin.settings (key, value, updated_at, updated_by) values (v_key, v_value, now(), (p_ctx ->> 'account_id')::uuid)
  on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by;
  perform nexora_admin.audit(p_ctx, 'settings.' || v_key, 'settings', v_key, format('Changed %s settings', replace(v_key, '_', ' ')),
    nexora_admin.diff(coalesce(v_before, '{}'), v_value));
  return jsonb_build_object('ok', true, 'value', v_value);
end $$;

-- ===========================================================================
-- Audit trail with filters and paging; security events
-- ===========================================================================
create or replace function nexora_admin.a_audit_log(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_search text := coalesce(nexora_admin.j_text(p_body, 'search', 80, 'Search'), '');
  v_area text := coalesce(nexora_admin.j_text(p_body, 'area', 40, 'Area'), '');
  v_from text := coalesce(nexora_admin.j_date(p_body, 'from', 'From')::text, '');
  v_to text := coalesce(nexora_admin.j_date(p_body, 'to', 'To')::text, '');
  v_limit int := case when coalesce(p_body ->> 'limit', '') ~ '^[0-9]{1,3}$' then least(500, greatest(1, (p_body ->> 'limit')::int)) else 100 end;
  v_offset int := case when coalesce(p_body ->> 'offset', '') ~ '^[0-9]{1,6}$' then (p_body ->> 'offset')::int else 0 end;
  v_where text := $w$ where ($1 = '' or summary ilike '%' || $1 || '%' or action ilike '%' || $1 || '%' or coalesce(actor_name, '') ilike '%' || $1 || '%')
    and ($2 = '' or action like $2 || '.%') and ($3 = '' or created_at >= $3::date) and ($4 = '' or created_at < $4::date + 1) $w$;
  v_total bigint;
begin
  perform nexora_admin.need(p_ctx, 'security');
  execute 'select count(*) from nexora_admin.audit_log' || v_where into v_total using v_search, v_area, v_from, v_to;
  return jsonb_build_object('total', v_total, 'limit', v_limit, 'offset', v_offset,
    'entries', nexora_admin.rows('select id, actor_name, action, target_type, target_id, summary, details, created_at from nexora_admin.audit_log'
      || v_where || format(' order by created_at desc, id desc limit %s offset %s', v_limit, v_offset), v_search, v_area, v_from, v_to),
    'areas', nexora_admin.rows('select split_part(action, ''.'', 1) as area, count(*)::int as entries from nexora_admin.audit_log group by 1 order by 1'));
end $$;

-- ===========================================================================
-- Entry point (server only)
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
  if p_action = 'auth-principal' then return nexora_admin.auth_principal(v_body); end if;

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
      'idle_minutes', (v_ctx #>> '{limits,idle}')::int, 'step_up_minutes', (v_ctx #>> '{limits,step_up}')::int,
      'expires_at', (select floor(extract(epoch from expires_at) * 1000) from nexora_admin.sessions where id = (v_ctx ->> 'session_id')::uuid));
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
    if sqlstate = '42501' then return nexora_admin.err('That record is protected and cannot be changed.', 'forbidden'); end if;
    raise warning 'nexora_admin_api % failed: % %', p_action, sqlstate, sqlerrm;
    return nexora_admin.err('The request could not be completed. Please try again.', 'internal_error');
  end;
end $$;

revoke all on function public.nexora_admin_api(text, text, jsonb) from public, anon, authenticated;
revoke all on all functions in schema nexora_admin from public;

commit;

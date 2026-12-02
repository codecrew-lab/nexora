-- NEXORA Admin Hub: teachers again, with codes the principal can always see,
-- plus assignment completion, an absentee watchlist and a fuller student
-- profile.
--
-- Teachers: the principal adds a teacher with a login code and a secret code.
-- The teacher's sign-in account is <login code>@teachers.nexora.local with the
-- bcrypt hash of the secret code as its password, so the teacher portal signs
-- in through the server's ordinary password sign-in (no server update needed).
-- Teachers have the 'teacher' role: full teacher-portal access, including
-- adding students.
--
-- The secret code is also kept readable in nexora_admin.teachers.access_code
-- so the principal can look it up at any time. Browser roles cannot read the
-- nexora_admin schema; only the Admin Hub's entry function returns it, to the
-- signed-in principal. It is left out of the JSON backup.

begin;

-- ===========================================================================
-- Teachers
-- ===========================================================================
alter table nexora_admin.teachers add column if not exists access_code text;

-- A teacher secret code: 6 to 60 visible characters, no spaces, stored in
-- capitals (sign-in compares it in capitals, so it is not case-sensitive).
create or replace function nexora_admin.j_teacher_code(p_body jsonb, p_key text)
returns text language plpgsql stable as $$
declare v text := upper(btrim(coalesce(p_body ->> p_key, '')));
begin
  if v !~ '^[!-~]{6,60}$' then perform nexora_admin.fail('A secret code is 6 to 60 letters, digits or symbols, without spaces.'); end if;
  return v;
end $$;

create or replace function nexora_admin.a_teachers_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  return jsonb_build_object(
    'teachers', nexora_admin.rows($q$
      select t.id, t.full_name, t.email, t.phone, t.login_code, t.access_code, t.subjects, t.classes, t.active, t.created_at,
             u.last_sign_in_at,
             (select count(*) from public.attendance_records a where a.marked_by = t.auth_user_id)::int as attendance_marked,
             (select count(*) from public.assignments a where a.created_by = t.auth_user_id)::int as assignments,
             (select count(*) from public.student_marks m where m.created_by = t.auth_user_id)::int as marks
      from nexora_admin.teachers t left join auth.users u on u.id = t.auth_user_id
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
  v_id uuid := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_uuid(p_body, 'id', 'Teacher') end;
  v_login text;
  v_code text;
  v_hash text;
  v_email_login text;
  v_user uuid;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  if length(coalesce(v_name, '')) < 2 then perform nexora_admin.fail('Enter the teacher''s full name.'); end if;
  if v_id is not null then
    update nexora_admin.teachers set full_name = v_name, email = v_email, phone = v_phone, subjects = v_subjects, classes = v_classes, updated_at = now()
    where id = v_id returning auth_user_id into v_user;
    if not found then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
    if v_user is not null then update auth.users set raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v_name) where id = v_user; end if;
    perform nexora_admin.audit(p_ctx, 'teacher.update', 'teacher', v_id::text, 'Updated teacher ' || v_name,
      jsonb_build_object('subjects', v_subjects, 'classes', v_classes));
    return jsonb_build_object('ok', true);
  end if;

  -- New teacher: the principal's browser sends both codes and the bcrypt hash
  -- of the secret code (the database has no bcrypt of its own).
  v_login := upper(btrim(coalesce(nexora_admin.j_text(p_body, 'login_code', 40, 'Login code', true), '')));
  if v_login !~ '^[A-Z0-9-]{6,40}$' then perform nexora_admin.fail('A login code is 6 to 40 letters, digits or hyphens.'); end if;
  v_code := nexora_admin.j_teacher_code(p_body, 'access_code');
  if v_code = v_login then perform nexora_admin.fail('The secret code must be different from the login code.'); end if;
  v_hash := nexora_admin.j_bcrypt(p_body, 'access_code_hash');
  v_email_login := lower(v_login) || '@teachers.nexora.local';
  if exists (select 1 from nexora_admin.teachers where login_code = v_login)
     or exists (select 1 from auth.users where lower(email) = v_email_login and deleted_at is null) then
    perform nexora_admin.fail(format('Login code %s is already in use.', v_login), 'conflict');
  end if;
  -- A removed teacher's old account keeps its e-mail; move it aside so the
  -- login code can be used again.
  update auth.users set email = email || '.removed-' || id::text where lower(email) = v_email_login and deleted_at is not null;
  insert into auth.users (email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
  values (v_email_login, v_hash, now(), '{"role":"teacher"}', jsonb_build_object('display_name', v_name)) returning id into v_user;
  insert into nexora_admin.teachers (auth_user_id, full_name, email, phone, login_code, access_code_hash, access_code, subjects, classes)
  values (v_user, v_name, v_email, v_phone, v_login, v_hash, v_code, v_subjects, v_classes) returning id into v_id;
  perform nexora_admin.audit(p_ctx, 'teacher.create', 'teacher', v_id::text, format('Added teacher %s (%s)', v_name, v_login));
  return jsonb_build_object('ok', true, 'id', v_id, 'login_code', v_login, 'access_code', v_code);
end $$;

create or replace function nexora_admin.a_teacher_reset_code(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v_code text := nexora_admin.j_teacher_code(p_body, 'access_code');
  v_hash text := nexora_admin.j_bcrypt(p_body, 'access_code_hash');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  perform nexora_admin.need_step_up(p_ctx);
  update nexora_admin.teachers set access_code_hash = v_hash, access_code = v_code, updated_at = now()
  where id = v_id returning full_name, login_code, auth_user_id into v;
  if v.full_name is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  if v_code = v.login_code then perform nexora_admin.fail('The secret code must be different from the login code.'); end if;
  update auth.users set encrypted_password = v_hash, updated_at = now() where id = v.auth_user_id;
  delete from auth.nexora_sessions where user_id = v.auth_user_id;
  perform nexora_admin.audit(p_ctx, 'teacher.reset_code', 'teacher', v_id::text, format('New secret code for %s; their sessions were ended', v.full_name));
  return jsonb_build_object('ok', true, 'login_code', v.login_code, 'access_code', v_code);
end $$;

-- ===========================================================================
-- Dashboard: no "teacher has no role" alert (roles are gone), and alerts for
-- frequent absences and overdue assignments.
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
  select count(*) into v_n from (
    select r.student_code from public.attendance_records r
    where r.status = 'Absent' and r.attendance_date > v_today - 30 group by r.student_code having count(*) >= 3) x;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'absentees', 'text', format('%s student%s absent 3 or more times in the last 30 days.', v_n, case when v_n > 1 then 's were' else ' was' end)); end if;
  select count(*) into v_n from public.assignments where due_date between v_today - 7 and v_today - 1;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'assignments', 'text', format('%s assignment%s due in the last week: check who has not completed.', v_n, case when v_n > 1 then 's were' else ' was' end)); end if;
  select count(*) into v_n from public.students where auth_user_id is null;
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'warn', 'view', 'students', 'text', format('%s student%s no portal password yet.', v_n, case when v_n > 1 then 's have' else ' has' end)); end if;
  select count(*) into v_n from public.students s where not exists (select 1 from public.student_rfid_cards c where c.student_id = s.id and c.active);
  if v_n > 0 then v_alerts := v_alerts || jsonb_build_object('tone', 'muted', 'view', 'attendance', 'text', format('%s student%s no active RFID card.', v_n, case when v_n > 1 then 's have' else ' has' end)); end if;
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

-- ===========================================================================
-- Assignment completion
-- ===========================================================================
-- An assignment reaches 'ALL', one student's code or 'CLASS:<class>'. A student
-- has completed it when their latest Completed / Not Completed update for it
-- says Completed. Notes alone do not count.
--
-- Body: from, to (due dates; default the last 30 days to 14 days ahead),
-- class_name, search.
create or replace function nexora_admin.a_assignment_completion(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_today date := nexora_admin.school_today();
  v_from date := coalesce(nexora_admin.j_date(p_body, 'from', 'From'), v_today - 30);
  v_to date := coalesce(nexora_admin.j_date(p_body, 'to', 'To'), v_today + 14);
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_search text := coalesce(nexora_admin.j_text(p_body, 'search', 100, 'Search'), '');
  v_base text := $c$
    with a as (
      select a.* from public.assignments a
      where coalesce(a.due_date, a.created_at::date) between $1::date and $2::date
        and ($4 = '' or a.title ilike '%' || $4 || '%' or a.subject ilike '%' || $4 || '%')
    ), latest as (
      select distinct on (u.assignment_id, u.student_code) u.assignment_id, u.student_code, u.status
      from public.student_updates u
      where u.assignment_id in (select id from a) and u.status in ('Completed', 'Not Completed')
      order by u.assignment_id, u.student_code, u.updated_at desc
    ), t as (
      select a.id as assignment_id, a.due_date, s.id as student_id, s.student_code, s.student_name, s.class_name,
             coalesce(l.status = 'Completed', false) as done
      from a join public.students s on (a.target_code = 'ALL' or a.target_code = 'CLASS:' || s.class_name or a.target_code = s.student_code)
      left join latest l on l.assignment_id = a.id and l.student_code = s.student_code
      where $3 = '' or s.class_name = $3
    ) $c$;
begin
  perform nexora_admin.need(p_ctx, 'students');
  if v_to < v_from then perform nexora_admin.fail('The end date is before the start date.'); end if;
  return jsonb_build_object('from', v_from, 'to', v_to, 'today', v_today,
    'assignments', nexora_admin.rows(v_base || $q$
      select a.id, a.title, a.subject, a.due_date, a.target_code, a.created_at,
             coalesce(u.raw_user_meta_data ->> 'display_name', case when lower(u.email) = 'teacher@auraway.app' then 'Teacher (shared)' end) as set_by,
             count(t.student_id)::int as assigned, count(t.student_id) filter (where t.done)::int as completed
      from a left join t on t.assignment_id = a.id left join auth.users u on u.id = a.created_by
      group by a.id, a.title, a.subject, a.due_date, a.target_code, a.created_at, u.raw_user_meta_data, u.email
      having $3 = '' or count(t.student_id) > 0
      order by a.due_date desc nulls last, a.id desc limit 300 $q$, v_from::text, v_to::text, v_class, v_search, v_today::text),
    'by_class', nexora_admin.rows(v_base || $q$
      select t.class_name, count(distinct t.assignment_id)::int as assignments, count(*)::int as assigned,
             count(*) filter (where t.done)::int as completed,
             count(*) filter (where not t.done and t.due_date < $5::date)::int as overdue
      from t group by t.class_name order by t.class_name $q$, v_from::text, v_to::text, v_class, v_search, v_today::text),
    'behind', nexora_admin.rows(v_base || $q$
      select t.student_id as id, t.student_code, t.student_name, t.class_name,
             count(*) filter (where not t.done)::int as pending, count(*)::int as assigned
      from t where t.due_date < $5::date
      group by t.student_id, t.student_code, t.student_name, t.class_name
      having count(*) filter (where not t.done) > 0
      order by pending desc, t.class_name, t.student_name limit 100 $q$, v_from::text, v_to::text, v_class, v_search, v_today::text));
end $$;

-- One assignment: every student it reaches and where they are with it.
create or replace function nexora_admin.a_assignment_detail(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Assignment');
  v_assignment jsonb;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select to_jsonb(q) into v_assignment from (
    select a.id, a.title, a.subject, a.due_date, a.target_code, a.created_at,
           coalesce(u.raw_user_meta_data ->> 'display_name', case when lower(u.email) = 'teacher@auraway.app' then 'Teacher (shared)' end) as set_by
    from public.assignments a left join auth.users u on u.id = a.created_by where a.id = v_id) q;
  if v_assignment is null then perform nexora_admin.fail('Assignment not found.', 'not_found'); end if;
  return jsonb_build_object('assignment', v_assignment,
    'students', nexora_admin.rows($q$
      select s.id, s.student_code, s.student_name, s.class_name,
             coalesce(l.status, 'No response') as status, l.updated_at, n.student_note
      from public.assignments a
      join public.students s on (a.target_code = 'ALL' or a.target_code = 'CLASS:' || s.class_name or a.target_code = s.student_code)
      left join lateral (select u.status, u.updated_at from public.student_updates u
        where u.assignment_id = a.id and u.student_code = s.student_code and u.status in ('Completed', 'Not Completed')
        order by u.updated_at desc limit 1) l on true
      left join lateral (select u.student_note from public.student_updates u
        where u.assignment_id = a.id and u.student_code = s.student_code and coalesce(u.student_note, '') <> ''
        order by u.updated_at desc limit 1) n on true
      where a.id = $1::bigint
      order by (l.status = 'Completed') nulls first, s.class_name, s.student_name $q$, v_id::text));
end $$;

-- ===========================================================================
-- Absentee watchlist
-- ===========================================================================
-- Body: days (1 to 365, default 30), min (absences or late arrivals that
-- put a student on the list, default 3), class_name.
create or replace function nexora_admin.a_absentees(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_today date := nexora_admin.school_today();
  v_days int := case when coalesce(p_body ->> 'days', '') ~ '^[0-9]{1,3}$' then least(greatest((p_body ->> 'days')::int, 1), 365) else 30 end;
  v_min int := case when coalesce(p_body ->> 'min', '') ~ '^[0-9]{1,3}$' then least(greatest((p_body ->> 'min')::int, 1), 365) else 3 end;
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
  v_from date;
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  v_from := v_today - (v_days - 1);
  return jsonb_build_object('from', v_from, 'to', v_today, 'days', v_days, 'min', v_min,
    'absent_today', (select count(*) from public.attendance_records r join public.students s on s.student_code = r.student_code
      where r.attendance_date = v_today and r.status = 'Absent' and (v_class = '' or s.class_name = v_class)),
    'students', nexora_admin.rows($q$
      select s.id, s.student_code, s.student_name, s.class_name,
             count(r.id)::int as days_marked,
             count(*) filter (where r.status = 'Present')::int as present,
             count(*) filter (where r.status = 'Absent')::int as absent,
             count(*) filter (where r.status = 'Leave')::int as leave,
             count(*) filter (where r.status = 'Present' and r.is_late)::int as late,
             max(r.attendance_date) filter (where r.status = 'Absent') as last_absent,
             count(*) filter (where r.status = 'Absent' and r.attendance_date > coalesce(lp.d, '1900-01-01'::date))::int as absent_in_a_row
      from public.students s
      join public.attendance_records r on r.student_code = s.student_code and r.attendance_date between $1::date and $2::date
      left join lateral (select max(p.attendance_date) as d from public.attendance_records p
        where p.student_code = s.student_code and p.status = 'Present' and p.attendance_date <= $2::date) lp on true
      where $3 = '' or s.class_name = $3
      group by s.id, s.student_code, s.student_name, s.class_name, lp.d
      having count(*) filter (where r.status = 'Absent') >= $4::int
          or count(*) filter (where r.status = 'Present' and r.is_late) >= $4::int
      order by absent desc, late desc, s.class_name, s.student_name limit 300 $q$, v_from::text, v_today::text, v_class, v_min::text));
end $$;

-- ===========================================================================
-- Student profile: marks, assignments and parent requests for one student
-- (the details, cards and attendance come from student-get).
-- ===========================================================================
create or replace function nexora_admin.a_student_profile(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Student');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select student_code, class_name into v from public.students where id = v_id;
  if v.student_code is null then perform nexora_admin.fail('Student not found.', 'not_found'); end if;
  return jsonb_build_object(
    'marks', nexora_admin.rows($q$
      select m.assessed_on, m.exam_name, m.subject, m.marks_obtained, m.marks_total,
             round(100.0 * m.marks_obtained / nullif(m.marks_total, 0), 1) as percent
      from public.student_marks m where m.student_id = $1::bigint order by m.assessed_on desc limit 60 $q$, v_id::text),
    'assignments', nexora_admin.rows($q$
      select a.id, a.title, a.subject, a.due_date, coalesce(l.status, 'No response') as status, l.updated_at
      from public.assignments a
      left join lateral (select u.status, u.updated_at from public.student_updates u
        where u.assignment_id = a.id and u.student_code = $1 and u.status in ('Completed', 'Not Completed')
        order by u.updated_at desc limit 1) l on true
      where a.target_code in ('ALL', $1, 'CLASS:' || $2)
      order by a.due_date desc nulls last, a.id desc limit 60 $q$, v.student_code, v.class_name),
    'parent_requests', (select jsonb_build_object('total', count(*), 'last_30_days', count(*) filter (where created_at > now() - interval '30 days'), 'last', max(created_at))
      from nexora_admin.parent_access_log where student_code = v.student_code and success));
end $$;

-- ===========================================================================
-- Messages to chosen students
-- ===========================================================================
-- An announcement can name students (student_codes). Then only those
-- students, and their parents, see it. Null means everyone in its audience
-- and class, as before.
alter table public.announcements add column if not exists student_codes text[];

create or replace function public.nexora_announcement_visible(p_audience text[], p_class text, p_codes text[])
returns boolean language sql stable set search_path = public, pg_temp as $$
  select public.nexora_content_visible(p_audience, p_class)
     and (p_codes is null or public.current_student_code() = any (p_codes)
          or (public.is_auraway_teacher() and 'teachers' = any (p_audience)));
$$;
revoke all on function public.nexora_announcement_visible(text[], text, text[]) from public;
grant execute on function public.nexora_announcement_visible(text[], text, text[]) to authenticated;

drop policy if exists announcements_read on public.announcements;
create policy announcements_read on public.announcements for select to authenticated
  using (published and publish_at <= now() and (expires_at is null or expires_at > now())
         and public.nexora_announcement_visible(audience, class_name, student_codes));

create or replace function public.nexora_school_content(p_student_code text default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_code text := upper(btrim(coalesce(p_student_code, '')));
  v_class text;
  v_portal jsonb := coalesce((select value from nexora_admin.settings where key = 'portal'), '{}');
begin
  if v_code = '' then
    -- Signed-in portal user: the same rules as the read policies.
    if auth.uid() is null then return jsonb_build_object('announcements', '[]'::jsonb, 'resources', '[]'::jsonb); end if;
    return jsonb_build_object(
      'announcements', coalesce((select jsonb_agg(a order by a.pinned desc, a.publish_at desc) from (
        select id, title, body, pinned, publish_at, (student_codes is not null) as personal from public.announcements
        where published and publish_at <= now() and (expires_at is null or expires_at > now())
          and public.nexora_announcement_visible(audience, class_name, student_codes)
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
      select id, title, body, pinned, publish_at, (student_codes is not null) as personal from public.announcements
      where published and publish_at <= now() and (expires_at is null or expires_at > now()) and 'parents' = any (audience)
        and (class_name is null or class_name = v_class) and (student_codes is null or v_code = any (student_codes))
      order by pinned desc, publish_at desc limit 30) a), '[]'),
    'resources', coalesce((select jsonb_agg(r) from (
      select id, title, description, kind, body, url, file_name, size_bytes, folder from public.school_resources
      where published and 'parents' = any (audience) and (class_name is null or class_name = v_class)
      order by folder nulls first, title limit 100) r), '[]'));
end $$;
revoke all on function public.nexora_school_content(text) from public;
grant execute on function public.nexora_school_content(text) to anon, authenticated;

-- Notices and messages: the whole school, one class, or chosen students
-- (target 'STUDENTS' with student_ids). Messages to students never go to the
-- teacher portal.
create or replace function nexora_admin.a_notify_send(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_title text := nexora_admin.j_text(p_body, 'title', 80, 'Title', true);
  v_message text := nexora_admin.j_text(p_body, 'message', 300, 'Message', true);
  v_who text := p_body ->> 'audience';
  v_target text := coalesce(nexora_admin.j_text(p_body, 'target', 160, 'Target'), 'ALL');
  v_class text;
  v_codes text[];
  v_audience text[];
  v_reach int;
begin
  perform nexora_admin.need(p_ctx, 'notifications');
  if v_who is null or v_who not in ('all', 'students', 'teachers', 'parents') then perform nexora_admin.fail('Choose who receives the message.'); end if;
  if v_target = 'STUDENTS' then
    if jsonb_typeof(p_body -> 'student_ids') <> 'array' or jsonb_array_length(p_body -> 'student_ids') = 0 then
      perform nexora_admin.fail('Choose at least one student.');
    end if;
    if jsonb_array_length(p_body -> 'student_ids') > 500 then perform nexora_admin.fail('Choose at most 500 students.'); end if;
    if exists (select 1 from jsonb_array_elements_text(p_body -> 'student_ids') x where x !~ '^[0-9]{1,18}$') then
      perform nexora_admin.fail('The student list is not valid. Reload the page and try again.');
    end if;
    select array_agg(distinct s.student_code) into v_codes from public.students s
    where s.id in (select x::bigint from jsonb_array_elements_text(p_body -> 'student_ids') x);
    if v_codes is null then perform nexora_admin.fail('Those students were not found.', 'not_found'); end if;
    if v_who = 'teachers' then perform nexora_admin.fail('A message to chosen students goes to the students and/or their parents.'); end if;
    v_audience := case v_who when 'all' then array['students', 'parents'] else array[v_who] end;
    insert into public.announcements (title, body, audience, class_name, student_codes, pinned, published, publish_at, expires_at)
    values ('✉️ ' || v_title, v_message, v_audience, null, v_codes, true, true, now(), now() + interval '7 days');
    v_reach := cardinality(v_codes);
    v_target := 'STUDENTS:' || v_reach;
  else
    if v_who = 'teachers' then v_target := 'ALL'; end if;
    if v_target <> 'ALL' and v_target !~ '^CLASS:.{1,60}$' then perform nexora_admin.fail('Send to the whole school, one class or chosen students.'); end if;
    v_class := case when v_target like 'CLASS:%' then substr(v_target, 7) end;
    v_audience := case v_who when 'all' then (case when v_class is null then array['students', 'teachers', 'parents'] else array['students', 'parents'] end) else array[v_who] end;
    insert into public.announcements (title, body, audience, class_name, pinned, published, publish_at, expires_at)
    values ('🔔 ' || v_title, v_message, v_audience, v_class, true, true, now(), now() + interval '7 days');
    select count(*) into v_reach from public.students where v_class is null or class_name = v_class;
  end if;
  insert into nexora_admin.notifications (title, message, audience, target, devices, sent, status, created_by)
  values (v_title, v_message, v_who, v_target, v_reach, v_reach, 'posted', (p_ctx ->> 'account_id')::uuid);
  perform nexora_admin.audit(p_ctx, 'notification.send', 'notification', null, format('Sent "%s" to %s (%s)', v_title, v_who,
    case when v_codes is not null then v_reach || ' chosen student(s)' when v_class is not null then 'class ' || v_class else 'whole school' end));
  return jsonb_build_object('ok', true, 'status', 'posted', 'reach', v_reach);
end $$;
revoke all on function nexora_admin.a_notify_send(jsonb, jsonb) from public;

revoke all on function nexora_admin.j_teacher_code(jsonb, text) from public;
revoke all on function nexora_admin.a_teachers_list(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_teacher_save(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_teacher_reset_code(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_dashboard(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_assignment_completion(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_assignment_detail(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_absentees(jsonb, jsonb) from public;
revoke all on function nexora_admin.a_student_profile(jsonb, jsonb) from public;

commit;

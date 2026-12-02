-- Principal's Admin Hub, second round:
--   * teachers added by the principal sign in with their own login code and
--     password; the students a teacher adds are seen only by that teacher
--     (and the principal). The shared teacher login sees the school's own
--     students (those no individual teacher added);
--   * announcements can target several classes, or particular students
--     (sent from an assignment's submission page);
--   * the principal sees assignments with each student's submission, and the
--     RFID present list of any day.
-- Teacher roles from the first version no longer limit anyone.

begin;

-- ---------------------------------------------------------------------------
-- 1. Who added a student
-- ---------------------------------------------------------------------------
alter table public.students add column if not exists added_by uuid references auth.users(id) on delete set null;
create index if not exists students_added_by_idx on public.students (added_by);

-- True when the signed-in user may see a student added by p_added_by:
-- not a teacher (students and parents keep their own rules), an individual
-- teacher and their own students, or the shared teacher login and the
-- students no individual teacher added.
create or replace function public.nexora_teacher_sees(p_added_by uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when not coalesce(public.is_auraway_teacher(), false) then true
    when exists (select 1 from nexora_admin.teachers t where t.auth_user_id = auth.uid()) then p_added_by is not distinct from auth.uid()
    else p_added_by is null
  end;
$$;

-- The role helpers keep their names (policies use them) but roles no longer limit.
create or replace function public.nexora_teacher_can(p_feature text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select true $$;

create or replace function public.nexora_teacher_class_ok(p_class text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select true $$;

create or replace function public.nexora_teacher_code_ok(p_student_code text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not coalesce(public.is_auraway_teacher(), false)
      or exists (select 1 from public.students s where s.student_code = p_student_code and public.nexora_teacher_sees(s.added_by));
$$;

create or replace function public.nexora_teacher_student_ok(p_student_id bigint)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not coalesce(public.is_auraway_teacher(), false)
      or exists (select 1 from public.students s where s.id = p_student_id and public.nexora_teacher_sees(s.added_by));
$$;

create or replace function public.nexora_my_teacher_access()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when not coalesce(public.is_auraway_teacher(), false) then jsonb_build_object('teacher', false)
    else coalesce((select jsonb_build_object('teacher', true, 'limited', false, 'individual', true, 'name', t.full_name, 'classes', t.classes)
                   from nexora_admin.teachers t where t.auth_user_id = auth.uid() limit 1),
                  jsonb_build_object('teacher', true, 'limited', false, 'individual', false))
  end;
$$;

grant execute on function public.nexora_teacher_sees(uuid) to authenticated;

do $$
declare
  r record;
begin
  for r in select * from (values
    ('students', 'select', 'public.nexora_teacher_sees(added_by)', null),
    ('students', 'insert', null, 'public.nexora_teacher_sees(added_by)'),
    ('students', 'update', 'public.nexora_teacher_sees(added_by)', 'public.nexora_teacher_sees(added_by)'),
    ('students', 'delete', 'public.nexora_teacher_sees(added_by)', null),
    ('student_rfid_cards', 'select', 'public.nexora_teacher_student_ok(student_id)', null),
    ('student_updates', 'select', 'public.nexora_teacher_code_ok(student_code)', null)
  ) as p(tbl, cmd, using_expr, check_expr) loop
    if to_regclass('public.' || r.tbl) is null then continue; end if;
    execute format('drop policy if exists %I on public.%I', 'nexora_role_' || r.cmd, r.tbl);
    execute format('create policy %I on public.%I as restrictive for %s to authenticated%s%s',
      'nexora_role_' || r.cmd, r.tbl, r.cmd,
      case when r.using_expr is not null then ' using (' || r.using_expr || ')' else '' end,
      case when r.check_expr is not null then ' with check (' || r.check_expr || ')' else '' end);
  end loop;
end $$;

-- A teacher adds a student in one step: the record (owned by an individual
-- teacher), the login (password bcrypt-hashed in the teacher's browser) and
-- optionally an RFID card.
create or replace function public.nexora_teacher_add_student(p_student_name text, p_class_name text, p_password_hash text, p_card_uid text default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_student_name, ''), '\s+', ' ', 'g')), '');
  v_class text := nullif(btrim(regexp_replace(coalesce(p_class_name, ''), '\s+', ' ', 'g')), '');
  v_uid text := upper(regexp_replace(btrim(coalesce(p_card_uid, '')), '[^a-fA-F0-9]', '', 'g'));
  v_owner uuid;
  v_prefix text;
  v_student public.students;
  v_card record;
begin
  if not coalesce(public.is_auraway_teacher(), false) then
    return jsonb_build_object('error', 'Only a signed-in teacher can add students.');
  end if;
  if v_name is null or length(v_name) > 120 then return jsonb_build_object('error', 'Enter the student''s full name (up to 120 characters).'); end if;
  if v_class is null or length(v_class) > 60 then return jsonb_build_object('error', 'Enter the class (up to 60 characters).'); end if;
  if coalesce(p_password_hash, '') !~ '^\$2[aby]\$1[0-2]\$[./A-Za-z0-9]{53}$' then return jsonb_build_object('error', 'The password could not be prepared. Reload the page and try again.'); end if;
  if btrim(coalesce(p_card_uid, '')) <> '' and v_uid !~ '^[0-9A-F]{8,20}$' then
    return jsonb_build_object('error', 'A card UID is 8 to 20 hex characters, for example 39C38E02.');
  end if;
  v_uid := nullif(v_uid, '');

  if v_uid is not null then
    select c.id, c.active, c.student_id, s.student_name into v_card from public.student_rfid_cards c
    left join public.students s on s.id = c.student_id where c.card_uid = v_uid for update of c;
    if v_card.id is not null and v_card.active then
      return jsonb_build_object('error', format('Card %s already belongs to %s. Deactivate it first, or use another card.', v_uid, coalesce(v_card.student_name, 'another student')));
    end if;
  end if;

  select auth.uid() into v_owner where exists (select 1 from nexora_admin.teachers t where t.auth_user_id = auth.uid());
  v_prefix := coalesce(nullif(left(regexp_replace(upper(v_class), '[^A-Z0-9]', '', 'g'), 20), ''), 'STU');
  for attempt in 1 .. 12 loop
    insert into public.students (student_code, student_name, class_name, added_by)
    values (v_prefix || '-' || (1000 + floor(random() * 9000))::int, v_name, v_class, v_owner)
    on conflict (student_code) do nothing returning * into v_student;
    exit when v_student.id is not null;
  end loop;
  if v_student.id is null then return jsonb_build_object('error', 'Could not create a unique student code. Try again.'); end if;

  perform nexora_admin.save_student_login(v_student.id, p_password_hash);
  if v_uid is not null then
    if v_card.id is not null then
      update public.student_rfid_cards set student_id = v_student.id, active = true where id = v_card.id;
    else
      insert into public.student_rfid_cards (student_id, card_uid, created_by) values (v_student.id, v_uid, auth.uid());
    end if;
  end if;
  return jsonb_build_object('student', jsonb_build_object('id', v_student.id, 'student_code', v_student.student_code,
    'student_name', v_student.student_name, 'class_name', v_student.class_name), 'card_uid', v_uid);
end $$;

revoke all on function public.nexora_teacher_add_student(text, text, text, text) from public;
grant execute on function public.nexora_teacher_add_student(text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Announcements for several classes or particular students
-- ---------------------------------------------------------------------------
alter table public.announcements add column if not exists class_names text[] not null default '{}';
alter table public.announcements add column if not exists student_codes text[] not null default '{}';

-- Does a class match an item's class filter (one class, several, or none)?
create or replace function public.nexora_class_match(p_class text, p_classes text[], p_target text)
returns boolean language sql immutable as $$
  select case when cardinality(coalesce(p_classes, '{}')) > 0 then p_target = any (p_classes)
              else p_class is null or p_class = p_target end;
$$;

create or replace function public.nexora_content_visible(p_audience text[], p_class text, p_classes text[], p_codes text[])
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (public.is_auraway_teacher() and 'teachers' = any (p_audience)
      and (p_class is null and cardinality(coalesce(p_classes, '{}')) = 0
           or not exists (select 1 from nexora_admin.teachers t where t.auth_user_id = auth.uid())
           or exists (select 1 from nexora_admin.teachers t where t.auth_user_id = auth.uid()
                      and (t.classes && coalesce(p_classes, '{}') or p_class = any (t.classes)))))
    or (public.current_student_id() is not null and 'students' = any (p_audience)
        and public.nexora_class_match(p_class, p_classes, public.current_student_class())
        and (cardinality(coalesce(p_codes, '{}')) = 0 or public.current_student_code() = any (p_codes))),
    false);
$$;
grant execute on function public.nexora_content_visible(text[], text, text[], text[]) to authenticated;
grant execute on function public.nexora_class_match(text, text[], text) to authenticated, anon;

drop policy if exists announcements_read on public.announcements;
create policy announcements_read on public.announcements for select to authenticated
  using (published and publish_at <= now() and (expires_at is null or expires_at > now())
         and public.nexora_content_visible(audience, class_name, class_names, student_codes));

create or replace function public.nexora_school_content(p_student_code text default null)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_code text := upper(btrim(coalesce(p_student_code, '')));
  v_class text;
  v_portal jsonb := coalesce((select value from nexora_admin.settings where key = 'portal'), '{}');
begin
  if v_code = '' then
    if auth.uid() is null then return jsonb_build_object('announcements', '[]'::jsonb, 'resources', '[]'::jsonb); end if;
    return jsonb_build_object(
      'announcements', coalesce((select jsonb_agg(a order by a.pinned desc, a.publish_at desc) from (
        select id, title, body, pinned, publish_at from public.announcements
        where published and publish_at <= now() and (expires_at is null or expires_at > now())
          and public.nexora_content_visible(audience, class_name, class_names, student_codes)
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
      where published and publish_at <= now() and (expires_at is null or expires_at > now()) and 'parents' = any (audience)
        and public.nexora_class_match(class_name, class_names, v_class)
        and (cardinality(student_codes) = 0 or v_code = any (student_codes))
      order by pinned desc, publish_at desc limit 30) a), '[]'),
    'resources', coalesce((select jsonb_agg(r) from (
      select id, title, description, kind, body, url, file_name, size_bytes, folder from public.school_resources
      where published and 'parents' = any (audience) and (class_name is null or class_name = v_class)
      order by folder nulls first, title limit 100) r), '[]'));
end $$;

create or replace function nexora_admin.a_announcement_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_title text := nexora_admin.j_text(p_body, 'title', 160, 'Title', true);
  v_text text := nexora_admin.j_long(p_body, 'body', 5000, 'Message');
  v_audience text[] := nexora_admin.j_audience(p_body);
  v_class text := nexora_admin.j_text(p_body, 'class_name', 60, 'Class');
  v_classes text[] := nexora_admin.j_list(p_body, 'class_names', 60, 200, 'classes');
  v_codes text[] := (select coalesce(array_agg(upper(x)), '{}') from unnest(nexora_admin.j_list(p_body, 'student_codes', 40, 3000, 'students')) x);
  v_at timestamptz := nexora_admin.j_time(p_body, 'publish_at', 'Publish from');
  v_until timestamptz := nexora_admin.j_time(p_body, 'expires_at', 'Show until');
  v_published boolean := nexora_admin.j_bool(p_body, 'published');
  v_id bigint := case when coalesce(p_body ->> 'id', '') <> '' then nexora_admin.j_id(p_body, 'id', 'Announcement') end;
begin
  perform nexora_admin.need(p_ctx, 'content');
  if v_text is null then perform nexora_admin.fail('Write the announcement.'); end if;
  if v_at is not null and v_until is not null and v_until <= v_at then perform nexora_admin.fail('The end must be after the start.'); end if;
  if cardinality(v_classes) > 0 then v_class := null; end if;
  if cardinality(v_codes) > 0 and exists (select 1 from unnest(v_codes) c where not exists (select 1 from public.students s where s.student_code = c)) then
    perform nexora_admin.fail('One of the chosen students no longer exists.');
  end if;
  if v_id is not null then
    update public.announcements set title = v_title, body = v_text, audience = v_audience, class_name = v_class, class_names = v_classes,
      student_codes = v_codes, pinned = nexora_admin.j_bool(p_body, 'pinned'), published = v_published,
      publish_at = coalesce(v_at, publish_at), expires_at = v_until, updated_at = now() where id = v_id;
    if not found then perform nexora_admin.fail('Announcement not found.', 'not_found'); end if;
  else
    insert into public.announcements (title, body, audience, class_name, class_names, student_codes, pinned, published, publish_at, expires_at)
    values (v_title, v_text, v_audience, v_class, v_classes, v_codes, nexora_admin.j_bool(p_body, 'pinned'), v_published, coalesce(v_at, now()), v_until)
    returning id into v_id;
  end if;
  perform nexora_admin.audit(p_ctx, case when coalesce(p_body ->> 'id', '') <> '' then 'announcement.update' else 'announcement.create' end, 'announcement', v_id::text,
    case when v_published then 'Published: ' else 'Saved draft: ' end || v_title,
    jsonb_build_object('audience', v_audience, 'classes', coalesce(nullif(v_classes, '{}'), array_remove(array[v_class], null)), 'students', cardinality(v_codes)));
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

-- ---------------------------------------------------------------------------
-- 3. Assignments and submissions, RFID present list
-- ---------------------------------------------------------------------------
-- Students an assignment is for: everyone, one class, or one student.
create or replace function nexora_admin.assignment_students(p_target text)
returns setof public.students language sql stable as $$
  select s.* from public.students s
  where p_target = 'ALL'
     or (p_target like 'CLASS:%' and s.class_name = substr(p_target, 7))
     or (p_target not like 'CLASS:%' and p_target <> 'ALL' and s.student_code = upper(p_target));
$$;

create or replace function nexora_admin.a_assignments_list(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_search text := coalesce(nexora_admin.j_text(p_body, 'search', 100, 'Search'), '');
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
begin
  perform nexora_admin.need(p_ctx, 'students');
  return jsonb_build_object('assignments', nexora_admin.rows($q$
    select a.id, a.title, a.subject, a.due_date, a.target_code, a.created_at,
           coalesce(t.full_name, u.raw_user_meta_data ->> 'display_name', 'Teacher') as teacher,
           (select count(*) from nexora_admin.assignment_students(a.target_code))::int as students,
           (select count(distinct d.student_code) from public.student_updates d where d.assignment_id = a.id and d.status = 'Completed'
              and d.student_code in (select x.student_code from nexora_admin.assignment_students(a.target_code) x))::int as submitted
    from public.assignments a
    left join auth.users u on u.id = a.created_by
    left join nexora_admin.teachers t on t.auth_user_id = a.created_by
    where ($1 = '' or a.title ilike '%' || $1 || '%' or a.subject ilike '%' || $1 || '%')
      and ($2 = '' or a.target_code in ('ALL', 'CLASS:' || $2)
           or exists (select 1 from public.students s where s.student_code = upper(a.target_code) and s.class_name = $2))
    order by a.due_date desc nulls last, a.created_at desc limit 300 $q$, v_search, v_class));
end $$;

create or replace function nexora_admin.a_assignment_detail(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := nexora_admin.j_id(p_body, 'id', 'Assignment');
  v public.assignments;
begin
  perform nexora_admin.need(p_ctx, 'students');
  select * into v from public.assignments where id = v_id;
  if v.id is null then perform nexora_admin.fail('Assignment not found.', 'not_found'); end if;
  return jsonb_build_object(
    'assignment', jsonb_build_object('id', v.id, 'title', v.title, 'subject', v.subject, 'due_date', v.due_date, 'target_code', v.target_code, 'created_at', v.created_at),
    'students', nexora_admin.rows($q$
      select s.student_code, s.student_name, s.class_name,
             coalesce(d.status, 'Not submitted') as status, d.student_note, d.updated_at
      from nexora_admin.assignment_students($1) s
      left join lateral (select u.status, u.student_note, u.updated_at from public.student_updates u
                         where u.assignment_id = $2::bigint and u.student_code = s.student_code
                         order by (u.status = 'Completed') desc, u.updated_at desc limit 1) d on true
      order by (d.status = 'Completed') nulls first, s.class_name, s.student_name $q$, v.target_code, v.id::text));
end $$;

create or replace function nexora_admin.a_rfid_present(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_date date := coalesce(nexora_admin.j_date(p_body, 'date', 'Date'), nexora_admin.school_today());
  v_class text := coalesce(nexora_admin.j_text(p_body, 'class_name', 60, 'Class'), '');
begin
  perform nexora_admin.need(p_ctx, 'attendance');
  return jsonb_build_object('date', v_date,
    'classes', (select coalesce(jsonb_agg(c order by c), '[]') from (select distinct class_name c from public.students where class_name is not null) x),
    'total', (select count(*) from public.students where v_class = '' or class_name = v_class),
    'present', nexora_admin.rows($q$
      select r.scanned_at, r.is_late, s.student_code, s.student_name, s.class_name, r.device_id
      from public.attendance_records r join public.students s on s.student_code = r.student_code
      where r.attendance_date = $1::date and r.source = 'rfid' and r.status = 'Present' and ($2 = '' or s.class_name = $2)
      order by r.scanned_at nulls last, s.class_name, s.student_name $q$, v_date::text, v_class));
end $$;

revoke all on function nexora_admin.assignment_students(text), nexora_admin.a_assignments_list(jsonb, jsonb),
  nexora_admin.a_assignment_detail(jsonb, jsonb), nexora_admin.a_rfid_present(jsonb, jsonb) from public;

-- ---------------------------------------------------------------------------
-- 4. Teachers' passwords the principal can look up again
-- ---------------------------------------------------------------------------
-- The principal asked to see each teacher's login code and password at any
-- time, so the password is also kept readable here (private schema: browser
-- roles cannot reach it; only the signed-in principal through the actions).
-- It is never included in backups or reports.
alter table nexora_admin.teachers add column if not exists password_view text;

alter function nexora_admin.a_teacher_save(jsonb, jsonb) rename to teacher_save_core;
alter function nexora_admin.a_teacher_reset_code(jsonb, jsonb) rename to teacher_reset_core;

create or replace function nexora_admin.teacher_password(p_body jsonb)
returns text language plpgsql stable as $$
declare v text := upper(btrim(coalesce(p_body ->> 'access_code', '')));
begin
  if v = '' then return null; end if;
  if v !~ '^[A-Z0-9-]{8,40}$' then perform nexora_admin.fail('A teacher password is 8 to 40 letters, digits or hyphens.'); end if;
  return v;
end $$;

create or replace function nexora_admin.a_teacher_save(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_password text := nexora_admin.teacher_password(p_body);
  v jsonb := nexora_admin.teacher_save_core(p_ctx, p_body);
begin
  if v ? 'login_code' and v_password is not null then
    update nexora_admin.teachers set password_view = v_password where id = (v ->> 'id')::uuid;
  end if;
  return v;
end $$;

create or replace function nexora_admin.a_teacher_reset_code(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_password text := nexora_admin.teacher_password(p_body);
  v jsonb := nexora_admin.teacher_reset_core(p_ctx, p_body);
begin
  update nexora_admin.teachers set password_view = v_password where id = nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  return v;
end $$;

create or replace function nexora_admin.a_teacher_codes(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_id uuid := nexora_admin.j_uuid(p_body, 'id', 'Teacher');
  v record;
begin
  perform nexora_admin.need(p_ctx, 'teachers');
  select full_name, login_code, password_view into v from nexora_admin.teachers where id = v_id;
  if v.full_name is null then perform nexora_admin.fail('Teacher not found.', 'not_found'); end if;
  perform nexora_admin.audit(p_ctx, 'teacher.view_codes', 'teacher', v_id::text, 'Viewed the sign-in codes of ' || v.full_name);
  return jsonb_build_object('full_name', v.full_name, 'login_code', v.login_code, 'password', v.password_view);
end $$;

revoke all on function nexora_admin.teacher_save_core(jsonb, jsonb), nexora_admin.teacher_reset_core(jsonb, jsonb),
  nexora_admin.teacher_password(jsonb), nexora_admin.a_teacher_save(jsonb, jsonb), nexora_admin.a_teacher_reset_code(jsonb, jsonb),
  nexora_admin.a_teacher_codes(jsonb, jsonb) from public;

commit;

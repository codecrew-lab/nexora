-- NEXORA Principal Hub, part 1: schema, security and portal rules.
--
-- Builds on the nexora_admin schema (20261202120000 … 20261205120000). The
-- Principal Hub page talks to the NEXORA server (POST /api/principal/<action>),
-- which adds per-address rate limits and bcrypt hashing and then calls
-- public.nexora_admin_api() with its own database privileges. Browser roles
-- can no longer call that function directly.
--
-- What changes:
--   * Principal sign-in checks the school code, login code and secret code
--     together (auth-principal) and answers every mistake the same way. The
--     old one-code-at-a-time steps are removed.
--   * Teachers get a Teacher Code (staff ID, not used to sign in), a status
--     (active / inactive / suspended) and responsibilities. They still sign in
--     with Login Code + Access Code, and the principal can always view both.
--     Existing teachers keep everything and receive a generated Teacher Code.
--   * Students can be archived (hidden from the portals, login and cards
--     switched off) and restored.
--   * Parent access can be paused per student; parents can send requests to
--     the school, which the principal answers.
--   * Attendance corrections keep the original record, need a reason and are
--     logged with who made them. The audit trail and the corrections log are
--     append-only.
--   * Subjects and academic years, principal-run examinations with results
--     held until published, class / teacher timetables with conflict checks,
--     and announcements to several classes.
--
-- Additive and idempotent. It never deletes school records.

begin;

-- ===========================================================================
-- 1. The entry function is for the server only
-- ===========================================================================
revoke all on function public.nexora_admin_api(text, text, jsonb) from public, anon, authenticated;

-- The account the principal's own records are written under (marks, manual
-- attendance, timetable periods). It has no password and is not a teacher, so
-- nobody can sign in to the portals with it.
insert into auth.users (email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
select 'principal-hub@nexora.local', now(), '{"role": "principal"}'::jsonb, '{"display_name": "Principal"}'::jsonb
where not exists (select 1 from auth.users where lower(email) = 'principal-hub@nexora.local');

create or replace function nexora_admin.principal_user_id()
returns uuid language sql stable as $$
  select id from auth.users where lower(email) = 'principal-hub@nexora.local' limit 1;
$$;

-- ===========================================================================
-- 2. Append-only logs
-- ===========================================================================
-- Rows may only be added. The one change allowed is the database clearing
-- account_id when an administrator account is removed (on delete set null).
create or replace function nexora_admin.append_only()
returns trigger language plpgsql as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'History records cannot be deleted.' using errcode = '42501';
  end if;
  if (to_jsonb(new) - 'account_id') is distinct from (to_jsonb(old) - 'account_id') or new.account_id is not null then
    raise exception 'History records cannot be changed.' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists audit_log_append_only on nexora_admin.audit_log;
create trigger audit_log_append_only before update or delete on nexora_admin.audit_log
  for each row execute function nexora_admin.append_only();
drop trigger if exists audit_log_no_truncate on nexora_admin.audit_log;
create trigger audit_log_no_truncate before truncate on nexora_admin.audit_log
  for each statement execute function nexora_admin.append_only();
create index if not exists audit_log_target_idx on nexora_admin.audit_log (target_type, target_id, created_at desc);
create index if not exists audit_log_action_idx on nexora_admin.audit_log (action, created_at desc);

-- ===========================================================================
-- 3. Principal sign-in: all three codes at once
-- ===========================================================================
-- Body: school_code, login_code, secret_code, ip, user_agent (the last two
-- from the server). Every code is checked every time, so neither the answer
-- nor its timing tells which one was wrong.
create or replace function nexora_admin.auth_principal(p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_school text := upper(btrim(coalesce(p_body ->> 'school_code', '')));
  v_login text := left(coalesce(p_body ->> 'login_code', ''), 60);
  v_secret text := btrim(coalesce(p_body ->> 'secret_code', ''));
  v_ip text := left(nullif(p_body ->> 'ip', ''), 100);
  v_agent text := left(nullif(p_body ->> 'user_agent', ''), 300);
  v_school_hash text := (select value ->> 'hash' from nexora_admin.settings where key = 'school_code');
  v_limits jsonb := nexora_admin.limits();
  v_account nexora_admin.accounts;
  v_school_ok boolean;
  v_secret_ok boolean;
  v_token text;
  v_expires timestamptz;
  c_wrong constant text := 'The sign-in details are not correct. Check all three codes and try again.';
begin
  if nexora_admin.guard_flood() then
    return nexora_admin.err('Too many sign-in attempts right now. Please wait a minute and try again.', 'too_many_attempts');
  end if;
  if v_school_hash is null or v_school_hash not like 'sha256i$%' or not exists (select 1 from nexora_admin.accounts where active) then
    return nexora_admin.err('The Principal Hub has not been set up yet. Ask the system administrator to run "npm run principal:setup" on the server.', 'not_configured');
  end if;

  v_school_ok := nexora_admin.check_code(left(v_school, 100), v_school_hash) and length(v_school) >= 4;
  select * into v_account from nexora_admin.accounts where login_lookup = nexora_admin.lookup_hash(v_login) for update;
  v_secret_ok := nexora_admin.check_code(left(v_secret, 100), v_account.secret_code_hash);

  if v_account.id is not null and v_account.locked_until > now() then
    perform nexora_admin.event('locked_sign_in', v_account.id, v_ip);
    -- Only someone holding all three codes learns that the account is locked.
    if v_school_ok and v_secret_ok then
      return nexora_admin.err('This account is locked for a while after too many failed attempts. Please try again later.', 'account_locked');
    end if;
    return nexora_admin.err(c_wrong, 'invalid_credentials');
  end if;

  if not (v_school_ok and v_account.id is not null and v_account.active and v_secret_ok) then
    perform nexora_admin.event('failed_principal_sign_in', v_account.id,
      concat_ws(' ', v_ip, format('(school code %s, login code %s, secret code %s)',
        case when v_school_ok then 'ok' else 'wrong' end,
        case when v_account.id is null then 'wrong' else 'ok' end,
        case when v_secret_ok then 'ok' else 'wrong' end)));
    if v_account.id is not null and v_account.active then
      if v_account.failed_attempts + 1 >= (v_limits ->> 'lock_after')::int then
        update nexora_admin.accounts set failed_attempts = 0,
          locked_until = now() + make_interval(mins => (v_limits ->> 'lock_minutes')::int) where id = v_account.id;
        perform nexora_admin.event('account_locked', v_account.id, (v_account.failed_attempts + 1) || ' failed sign-ins');
      else
        update nexora_admin.accounts set failed_attempts = failed_attempts + 1 where id = v_account.id;
      end if;
    end if;
    return nexora_admin.err(c_wrong, 'invalid_credentials');
  end if;

  v_token := encode(nexora_admin.random_bytes(32), 'hex');
  v_expires := now() + make_interval(hours => (v_limits ->> 'max_hours')::int);
  delete from nexora_admin.sessions where expires_at <= now() or last_seen_at < now() - interval '1 day';
  insert into nexora_admin.sessions (account_id, token_hash, ip, user_agent, expires_at, step_up_at)
  values (v_account.id, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), v_ip, v_agent, v_expires, now());
  update nexora_admin.accounts set failed_attempts = 0, locked_until = null, last_login_at = now() where id = v_account.id;
  -- Records the principal writes show the principal's name in the portals.
  update auth.users set raw_user_meta_data = raw_user_meta_data || jsonb_build_object('display_name', v_account.display_name)
  where id = nexora_admin.principal_user_id();
  perform nexora_admin.event('sign_in', v_account.id, v_ip);
  return jsonb_build_object('token', v_token, 'expires_at', floor(extract(epoch from v_expires) * 1000),
    'idle_minutes', (v_limits ->> 'idle')::int, 'admin', nexora_admin.account_json(v_account.id));
end $$;

drop function if exists nexora_admin.auth_school(jsonb);
drop function if exists nexora_admin.auth_login(jsonb);
drop function if exists nexora_admin.auth_secret(jsonb);

-- ===========================================================================
-- 4. Teachers: Teacher Code, status, responsibilities, sign-in log
-- ===========================================================================
alter table nexora_admin.teachers
  add column if not exists teacher_code text,
  add column if not exists status text not null default 'active',
  add column if not exists status_reason text,
  add column if not exists responsibilities text,
  add column if not exists credentials_reset_at timestamptz;

update nexora_admin.teachers set status = 'inactive' where not active and status = 'active';

do $$
declare
  r record;
  v text;
begin
  for r in select id from nexora_admin.teachers where teacher_code is null loop
    loop
      v := nexora_admin.generate_code('TCH', 1, 5);
      exit when not exists (select 1 from nexora_admin.teachers where teacher_code = v);
    end loop;
    update nexora_admin.teachers set teacher_code = v where id = r.id;
  end loop;
end $$;

alter table nexora_admin.teachers alter column teacher_code set not null;
create unique index if not exists teachers_teacher_code_key on nexora_admin.teachers (teacher_code);

do $$
begin
  alter table nexora_admin.teachers add constraint teachers_teacher_code_format check (teacher_code ~ '^[A-Z0-9-]{3,40}$');
exception when duplicate_object then null;
end $$;
do $$
begin
  alter table nexora_admin.teachers add constraint teachers_status_check check (status in ('active', 'inactive', 'suspended'));
exception when duplicate_object then null;
end $$;
do $$
begin
  alter table nexora_admin.teachers add constraint teachers_text_lengths
    check ((responsibilities is null or length(responsibilities) <= 500) and (status_reason is null or length(status_reason) <= 300));
exception when duplicate_object then null;
end $$;

-- Teachers keep signing in with their login code and access code. The school
-- wants the principal to be able to look both up at any time, so the readable
-- access code (added in 20261205120000) stays; only the server's entry function
-- returns it, to the signed-in principal. Nothing existing is removed.
alter table nexora_admin.teachers add column if not exists access_code text;

create table if not exists nexora_admin.teacher_sign_ins (
  id bigint generated by default as identity primary key,
  teacher_id uuid references nexora_admin.teachers(id) on delete cascade,
  teacher_code text,
  success boolean not null,
  reason text,
  ip text,
  created_at timestamptz not null default now()
);
create index if not exists teacher_sign_ins_teacher_idx on nexora_admin.teacher_sign_ins (teacher_id, created_at desc);
create index if not exists teacher_sign_ins_created_idx on nexora_admin.teacher_sign_ins (created_at desc);

-- ===========================================================================
-- 5. Students: archive
-- ===========================================================================
alter table public.students
  add column if not exists archived_at timestamptz,
  add column if not exists archived_reason text check (archived_reason is null or length(archived_reason) <= 300);
create index if not exists students_archived_idx on public.students (archived_at) where archived_at is not null;

-- Archived students disappear from the teacher and student portals. Their
-- records stay, and the principal can restore them.
drop policy if exists nexora_hide_archived on public.students;
create policy nexora_hide_archived on public.students as restrictive for select to authenticated
  using (archived_at is null);

-- ===========================================================================
-- 6. Parents: access per student, requests to the school
-- ===========================================================================
create table if not exists nexora_admin.parent_access_blocks (
  student_id bigint primary key references public.students(id) on delete cascade,
  reason text check (reason is null or length(reason) <= 300),
  created_by text,
  created_at timestamptz not null default now()
);

create table if not exists nexora_admin.parent_messages (
  id bigint generated by default as identity primary key,
  student_id bigint references public.students(id) on delete set null,
  student_code text not null,
  parent_name text not null check (length(btrim(parent_name)) between 2 and 120),
  contact text check (contact is null or length(contact) <= 200),
  subject text not null check (length(btrim(subject)) between 2 and 160),
  message text not null check (length(btrim(message)) between 2 and 2000),
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved')),
  response text check (response is null or length(response) <= 2000),
  responded_at timestamptz,
  responded_by text,
  created_at timestamptz not null default now()
);
create index if not exists parent_messages_status_idx on nexora_admin.parent_messages (status, created_at desc);
create index if not exists parent_messages_code_idx on nexora_admin.parent_messages (student_code, created_at desc);

-- Whether a parent may open the portal with this student code: the school
-- switch, the student exists and is not archived, and access is not paused.
create or replace function nexora_admin.parent_access_ok(p_code text)
returns boolean language sql stable as $$
  select coalesce((select (value ->> 'parent_code_access')::boolean from nexora_admin.settings where key = 'portal'), true)
     and exists (select 1 from public.students s
                 where s.student_code = upper(btrim(coalesce(p_code, ''))) and s.archived_at is null
                   and not exists (select 1 from nexora_admin.parent_access_blocks b where b.student_id = s.id));
$$;

-- ===========================================================================
-- 7. Attendance corrections
-- ===========================================================================
alter table public.attendance_records
  add column if not exists corrected_at timestamptz,
  add column if not exists corrected_by text check (corrected_by is null or length(corrected_by) <= 120);

create table if not exists nexora_admin.attendance_corrections (
  id bigint generated by default as identity primary key,
  attendance_id bigint,
  student_code text not null,
  attendance_date date not null,
  before jsonb,
  after jsonb,
  reason text not null check (length(btrim(reason)) between 3 and 300),
  account_id uuid references nexora_admin.accounts(id) on delete set null,
  actor_name text,
  created_at timestamptz not null default now()
);
create index if not exists attendance_corrections_student_idx on nexora_admin.attendance_corrections (student_code, attendance_date desc);
create index if not exists attendance_corrections_created_idx on nexora_admin.attendance_corrections (created_at desc);

drop trigger if exists attendance_corrections_append_only on nexora_admin.attendance_corrections;
create trigger attendance_corrections_append_only before update or delete on nexora_admin.attendance_corrections
  for each row execute function nexora_admin.append_only();
drop trigger if exists attendance_corrections_no_truncate on nexora_admin.attendance_corrections;
create trigger attendance_corrections_no_truncate before truncate on nexora_admin.attendance_corrections
  for each statement execute function nexora_admin.append_only();

create index if not exists attendance_records_code_date_idx on public.attendance_records (student_code, attendance_date desc);

-- ===========================================================================
-- 8. Subjects and academic years
-- ===========================================================================
create table if not exists nexora_admin.subjects (
  name text primary key check (length(btrim(name)) between 1 and 80),
  code text check (code is null or code ~ '^[A-Z0-9-]{1,20}$'),
  created_at timestamptz not null default now()
);
insert into nexora_admin.subjects (name)
select distinct btrim(subject) from public.student_marks where btrim(subject) <> ''
on conflict (name) do nothing;
insert into nexora_admin.subjects (name)
select distinct btrim(subject) from public.assignments where btrim(subject) <> '' and length(btrim(subject)) <= 80
on conflict (name) do nothing;
insert into nexora_admin.subjects (name)
select distinct btrim(x) from nexora_admin.teachers, unnest(subjects) x where btrim(x) <> ''
on conflict (name) do nothing;

create table if not exists nexora_admin.academic_years (
  id bigint generated by default as identity primary key,
  name text not null unique check (length(btrim(name)) between 2 and 40),
  starts_on date,
  ends_on date,
  is_current boolean not null default false,
  created_at timestamptz not null default now(),
  check (starts_on is null or ends_on is null or ends_on > starts_on)
);
create unique index if not exists academic_years_one_current on nexora_admin.academic_years (is_current) where is_current;
insert into nexora_admin.academic_years (name, starts_on, ends_on, is_current)
select value ->> 'name', nullif(value ->> 'starts_on', '')::date, nullif(value ->> 'ends_on', '')::date, true
from nexora_admin.settings
where key = 'academic_year' and coalesce(value ->> 'name', '') <> ''
  and not exists (select 1 from nexora_admin.academic_years)
on conflict (name) do nothing;

-- ===========================================================================
-- 9. Examinations run by the principal; results held until published
-- ===========================================================================
alter table public.nexora_exams
  add column if not exists class_names text[],
  add column if not exists max_marks numeric(7,2) check (max_marks is null or (max_marks > 0 and max_marks <= 1000)),
  add column if not exists results_status text not null default 'not_applicable',
  add column if not exists results_published_at timestamptz,
  add column if not exists academic_year text check (academic_year is null or length(academic_year) <= 40);

do $$
begin
  alter table public.nexora_exams add constraint nexora_exams_results_status_check
    check (results_status in ('not_applicable', 'pending', 'published'));
exception when duplicate_object then null;
end $$;

alter table public.nexora_exams drop constraint if exists nexora_exams_created_by_role_check;
alter table public.nexora_exams add constraint nexora_exams_created_by_role_check check (created_by_role in ('teacher', 'principal'));

create index if not exists nexora_exams_held_idx on public.nexora_exams (lower(title), lower(subject)) where results_status = 'pending';
create index if not exists student_marks_exam_idx on public.student_marks (lower(exam_name), lower(subject));

-- Marks for a principal-run examination reach students only once the
-- principal publishes the results. Every other mark is unaffected.
create or replace function public.nexora_marks_released(p_exam text, p_subject text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (select 1 from public.nexora_exams e
                     where e.results_status = 'pending' and lower(e.title) = lower(p_exam) and lower(e.subject) = lower(p_subject));
$$;
revoke all on function public.nexora_marks_released(text, text) from public;
grant execute on function public.nexora_marks_released(text, text) to authenticated;

drop policy if exists nexora_marks_release on public.student_marks;
create policy nexora_marks_release on public.student_marks as restrictive for select to authenticated
  using ((select public.is_auraway_teacher()) or public.nexora_marks_released(exam_name, subject));

-- ===========================================================================
-- 10. Timetable: classes, teachers, subjects, drafts
-- ===========================================================================
alter table public.pulse_timetable
  add column if not exists class_name text check (class_name is null or length(btrim(class_name)) between 1 and 60),
  add column if not exists teacher_id uuid references nexora_admin.teachers(id) on delete set null,
  add column if not exists subject text check (subject is null or length(subject) <= 80),
  add column if not exists published boolean not null default true;
create index if not exists pulse_timetable_class_idx on public.pulse_timetable (class_name, day_of_week, start_time);
create index if not exists pulse_timetable_teacher_idx on public.pulse_timetable (teacher_id);

-- Students see published periods for the whole school and for their class.
-- Teachers see everything (they keep editing the shared timetable).
drop policy if exists "Students and teachers can view timetable" on public.pulse_timetable;
create policy "Students and teachers can view timetable"
  on public.pulse_timetable for select to authenticated
  using (
    (select public.is_auraway_teacher())
    or ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'student'
        and published and (class_name is null or class_name = (select public.current_student_class())))
  );

-- Overlapping periods of one teacher, or of one class, on the same day.
create or replace function nexora_admin.timetable_conflicts()
returns table (kind text, who text, day_of_week text, a_id uuid, a_title text, a_start time, a_end time,
               b_id uuid, b_title text, b_start time, b_end time)
language sql stable as $$
  select 'teacher', t.full_name, a.day_of_week, a.id, a.title, a.start_time, a.end_time, b.id, b.title, b.start_time, b.end_time
  from public.pulse_timetable a
  join public.pulse_timetable b on b.day_of_week = a.day_of_week and a.id < b.id and b.teacher_id = a.teacher_id
   and a.start_time < b.end_time and b.start_time < a.end_time
  join nexora_admin.teachers t on t.id = a.teacher_id
  union all
  select 'class', a.class_name, a.day_of_week, a.id, a.title, a.start_time, a.end_time, b.id, b.title, b.start_time, b.end_time
  from public.pulse_timetable a
  join public.pulse_timetable b on b.day_of_week = a.day_of_week and a.id < b.id and b.class_name = a.class_name
   and a.start_time < b.end_time and b.start_time < a.end_time;
$$;

-- ===========================================================================
-- 11. Announcements: several classes, withdrawal
-- ===========================================================================
alter table public.announcements
  add column if not exists class_names text[],
  add column if not exists withdrawn_at timestamptz,
  add column if not exists created_by_name text check (created_by_name is null or length(created_by_name) <= 120);

create or replace function public.nexora_announcement_for_me(p_audience text[], p_class text, p_codes text[], p_classes text[])
returns boolean language sql stable set search_path = public, pg_temp as $$
  select coalesce(
    (public.is_auraway_teacher() and 'teachers' = any (p_audience))
    or (public.current_student_id() is not null and 'students' = any (p_audience)
        and (p_class is null or p_class = public.current_student_class())
        and (p_classes is null or public.current_student_class() = any (p_classes))
        and (p_codes is null or public.current_student_code() = any (p_codes))),
    false);
$$;
revoke all on function public.nexora_announcement_for_me(text[], text, text[], text[]) from public;
grant execute on function public.nexora_announcement_for_me(text[], text, text[], text[]) to authenticated;

drop policy if exists announcements_read on public.announcements;
create policy announcements_read on public.announcements for select to authenticated
  using (published and publish_at <= now() and (expires_at is null or expires_at > now())
         and public.nexora_announcement_for_me(audience, class_name, student_codes, class_names));

-- What a parent sees for one student code (used by the server's parent report).
create or replace function nexora_admin.parent_announcements(p_code text, p_class text)
returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(a), '[]') from (
    select id, title, body, pinned, publish_at, (student_codes is not null) as personal from public.announcements
    where published and publish_at <= now() and (expires_at is null or expires_at > now()) and 'parents' = any (audience)
      and (class_name is null or class_name = p_class) and (class_names is null or p_class = any (class_names))
      and (student_codes is null or p_code = any (student_codes))
    order by pinned desc, publish_at desc limit 30) a;
$$;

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
          and public.nexora_announcement_for_me(audience, class_name, student_codes, class_names)
        order by pinned desc, publish_at desc limit 30) a), '[]'),
      'resources', coalesce((select jsonb_agg(r order by r.folder nulls first, r.title) from (
        select id, title, description, kind, body, url, file_name, size_bytes, folder from public.school_resources
        where published and public.nexora_content_visible(audience, class_name) limit 100) r), '[]'));
  end if;
  if v_code !~ '^[A-Z0-9-]{4,40}$' then return jsonb_build_object('error', 'Unknown student code.'); end if;
  select class_name into v_class from public.students where student_code = v_code and archived_at is null;
  insert into nexora_admin.parent_access_log (student_code, success) values (v_code, v_class is not null);
  if v_class is null then return jsonb_build_object('error', 'Unknown student code.'); end if;
  return jsonb_build_object(
    'closed', not nexora_admin.parent_access_ok(v_code),
    'hidden', to_jsonb(array(select x from unnest(array['attendance', 'homework', 'timetable', 'teacher_notes']) x
                             where (v_portal ->> ('parent_show_' || x))::boolean is false)),
    'announcements', case when nexora_admin.parent_access_ok(v_code) then nexora_admin.parent_announcements(v_code, v_class) else '[]'::jsonb end,
    'resources', case when not nexora_admin.parent_access_ok(v_code) then '[]'::jsonb else coalesce((select jsonb_agg(r) from (
      select id, title, description, kind, body, url, file_name, size_bytes, folder from public.school_resources
      where published and 'parents' = any (audience) and (class_name is null or class_name = v_class)
      order by folder nulls first, title limit 100) r), '[]') end);
end $$;
revoke all on function public.nexora_school_content(text) from public;
grant execute on function public.nexora_school_content(text) to anon, authenticated;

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
      and nexora_admin.parent_access_ok(v_code);
  end if;
  if not coalesce(v_ok, false) then return jsonb_build_object('error', 'This file is not available to you.'); end if;
  return (select jsonb_build_object('file_name', r.file_name, 'mime_type', r.mime_type, 'data', encode(f.data, 'base64'))
          from public.school_resources r join nexora_admin.resource_files f on f.resource_id = r.id where r.id = p_id);
end $$;
revoke all on function public.nexora_resource_file(bigint, text) from public;
grant execute on function public.nexora_resource_file(bigint, text) to anon, authenticated;

-- ===========================================================================
-- 12. Settings: portal availability and notification preferences
-- ===========================================================================
update nexora_admin.settings
set value = jsonb_build_object('student_portal', true, 'teacher_portal', true) || value
where key = 'portal';
insert into nexora_admin.settings (key, value) values
  ('notifications', '{"homework": true, "attendance": true, "marks": true, "announcements": true}')
on conflict (key) do nothing;

revoke all on all tables in schema nexora_admin from public, anon, authenticated;
revoke all on all functions in schema nexora_admin from public;

commit;

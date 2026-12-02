-- NEXORA Admin Hub backend, inside the database.
--
-- The Admin Hub talks to one function, public.nexora_admin_api(p_action,
-- p_token, p_body), through the server's existing /api/rpc endpoint. Every
-- check (the three sign-in steps, sessions, roles, permissions, step-up
-- confirmation) and every change happens here, as SECURITY DEFINER code that
-- owns the tables. Browser roles still cannot read or write nexora_admin.*.
--
-- Codes are hashed with salted, iterated SHA-256 (sha256() is built in; the
-- pgcrypto extension is not available on the hosted database). Every code is
-- long and random, so this is strong. Portal passwords and teacher access
-- codes arrive as bcrypt hashes made in the administrator's browser, so the
-- server's normal password sign-in accepts them.
--
-- Also here:
--   * named administrator roles (a permission set per role);
--   * teacher roles: which features and classes an individual teacher may use,
--     enforced by RESTRICTIVE row-level-security policies (they only narrow
--     what the existing policies allow; the shared teacher account and
--     teachers without a role keep full access);
--   * public.nexora_school_content / nexora_resource_file / nexora_my_teacher_access
--     for the portals.
--
-- Re-run `npm run admin:setup` after applying this: codes made for the
-- previous (server-side) Admin Hub cannot be checked here.

begin;

-- ===========================================================================
-- 1. Building blocks
-- ===========================================================================
create or replace function nexora_admin.random_bytes(p_count integer)
returns bytea language sql volatile set search_path = pg_catalog, pg_temp as $$
  select substring(string_agg(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), ''::bytea) from 1 for p_count)
  from generate_series(1, (p_count + 15) / 16);
$$;

-- 'sha256i$<rounds>$<salt hex>$<hash hex>'
create or replace function nexora_admin.hash_code(p_code text, p_salt bytea default null, p_rounds integer default 20000)
returns text language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare
  v_salt bytea := coalesce(p_salt, nexora_admin.random_bytes(16));
  v_hash bytea := sha256(v_salt || convert_to(coalesce(p_code, ''), 'UTF8'));
begin
  for i in 2 .. p_rounds loop
    v_hash := sha256(v_hash || v_salt);
  end loop;
  return 'sha256i$' || p_rounds || '$' || encode(v_salt, 'hex') || '$' || encode(v_hash, 'hex');
end $$;

create or replace function nexora_admin.check_code(p_code text, p_stored text)
returns boolean language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare
  v_parts text[] := string_to_array(coalesce(p_stored, ''), '$');
begin
  if array_length(v_parts, 1) is distinct from 4 or v_parts[1] <> 'sha256i' then
    -- Same work as a real check, so a missing account answers as slowly.
    perform nexora_admin.hash_code(coalesce(p_code, ''), '\x00'::bytea);
    return false;
  end if;
  return nexora_admin.hash_code(coalesce(p_code, ''), decode(v_parts[3], 'hex'), v_parts[2]::integer) = p_stored;
end $$;

-- A fixed salt for looking up an administrator by login code.
insert into nexora_admin.settings (key, value)
values ('code_salt', jsonb_build_object('salt', encode(nexora_admin.random_bytes(16), 'hex')))
on conflict (key) do nothing;

create or replace function nexora_admin.lookup_hash(p_code text)
returns text language sql volatile set search_path = pg_catalog, pg_temp as $$
  select nexora_admin.hash_code(upper(btrim(coalesce(p_code, ''))),
    decode((select value ->> 'salt' from nexora_admin.settings where key = 'code_salt'), 'hex'));
$$;

-- Random code in groups, e.g. ADM-7KQ2-M9XD (no 0/O or 1/I).
create or replace function nexora_admin.generate_code(p_prefix text, p_groups integer, p_size integer)
returns text language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := nexora_admin.random_bytes(p_groups * p_size);
  v_parts text[] := case when coalesce(p_prefix, '') = '' then '{}'::text[] else array[p_prefix] end;
  v_part text;
begin
  for g in 0 .. p_groups - 1 loop
    v_part := '';
    for i in 0 .. p_size - 1 loop
      v_part := v_part || substr(v_alphabet, get_byte(v_bytes, g * p_size + i) % 32 + 1, 1);
    end loop;
    v_parts := v_parts || v_part;
  end loop;
  return array_to_string(v_parts, '-');
end $$;

create or replace function nexora_admin.fail(p_message text, p_code text default 'invalid_input')
returns void language plpgsql as $$
begin
  raise exception using errcode = 'P0001', message = p_message, hint = p_code;
end $$;

create or replace function nexora_admin.err(p_message text, p_code text)
returns jsonb language sql immutable as $$
  select jsonb_build_object('error', jsonb_build_object('message', p_message, 'code', p_code));
$$;

-- ---------------------------------------------------------------- input
create or replace function nexora_admin.j_text(p_body jsonb, p_key text, p_max integer, p_label text, p_required boolean default false)
returns text language plpgsql stable as $$
declare
  v text := nullif(btrim(regexp_replace(coalesce(p_body ->> p_key, ''), '\s+', ' ', 'g')), '');
begin
  if p_required and v is null then perform nexora_admin.fail(p_label || ' is required.'); end if;
  if length(v) > p_max then perform nexora_admin.fail(format('%s must be at most %s characters.', p_label, p_max)); end if;
  return v;
end $$;

create or replace function nexora_admin.j_long(p_body jsonb, p_key text, p_max integer, p_label text)
returns text language plpgsql stable as $$
declare
  v text := nullif(btrim(replace(coalesce(p_body ->> p_key, ''), E'\r\n', E'\n')), '');
begin
  if length(v) > p_max then perform nexora_admin.fail(format('%s must be at most %s characters.', p_label, p_max)); end if;
  return v;
end $$;

create or replace function nexora_admin.j_email(p_body jsonb, p_key text, p_label text default 'E-mail')
returns text language plpgsql stable as $$
declare v text := lower(nexora_admin.j_text(p_body, p_key, 200, p_label));
begin
  if v is not null and v !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then perform nexora_admin.fail(p_label || ' is not a valid address.'); end if;
  return v;
end $$;

create or replace function nexora_admin.j_phone(p_body jsonb, p_key text, p_label text default 'Phone')
returns text language plpgsql stable as $$
declare v text := nexora_admin.j_text(p_body, p_key, 40, p_label);
begin
  if v is not null and v !~ '^[+0-9 ()-]{5,40}$' then perform nexora_admin.fail(p_label || ' may contain digits, spaces, +, - and brackets only.'); end if;
  return v;
end $$;

create or replace function nexora_admin.j_id(p_body jsonb, p_key text, p_label text default 'Record')
returns bigint language plpgsql stable as $$
declare v text := p_body ->> p_key;
begin
  if v is null or v !~ '^[0-9]{1,15}$' or v::bigint <= 0 then perform nexora_admin.fail(p_label || ' is not valid.'); end if;
  return v::bigint;
end $$;

create or replace function nexora_admin.j_uuid(p_body jsonb, p_key text, p_label text default 'Record')
returns uuid language plpgsql stable as $$
declare v text := p_body ->> p_key;
begin
  if v is null or v !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then perform nexora_admin.fail(p_label || ' is not valid.'); end if;
  return v::uuid;
end $$;

create or replace function nexora_admin.j_date(p_body jsonb, p_key text, p_label text default 'Date', p_required boolean default false)
returns date language plpgsql stable as $$
declare v text := nullif(p_body ->> p_key, '');
begin
  if v is null then
    if p_required then perform nexora_admin.fail(p_label || ' is required.'); end if;
    return null;
  end if;
  if v !~ '^\d{4}-\d{2}-\d{2}$' then perform nexora_admin.fail(p_label || ' must be a date (YYYY-MM-DD).'); end if;
  begin
    return v::date;
  exception when others then
    perform nexora_admin.fail(p_label || ' must be a date (YYYY-MM-DD).');
  end;
  return null;
end $$;

create or replace function nexora_admin.j_time(p_body jsonb, p_key text, p_label text)
returns timestamptz language plpgsql stable as $$
declare v text := nullif(p_body ->> p_key, '');
begin
  if v is null then return null; end if;
  begin
    return v::timestamptz;
  exception when others then
    perform nexora_admin.fail(p_label || ' must be a valid date and time.');
  end;
  return null;
end $$;

create or replace function nexora_admin.j_bool(p_body jsonb, p_key text)
returns boolean language sql stable as $$
  select coalesce(jsonb_typeof(p_body -> p_key) = 'boolean' and (p_body ->> p_key)::boolean, false);
$$;

-- A list from a JSON array or a comma-separated string, trimmed and de-duplicated.
create or replace function nexora_admin.j_list(p_body jsonb, p_key text, p_max_items integer, p_item_max integer, p_label text)
returns text[] language plpgsql stable as $$
declare
  v_raw text[];
  v_out text[] := '{}';
  v_item text;
begin
  if jsonb_typeof(p_body -> p_key) = 'array' then
    select coalesce(array_agg(x), '{}') into v_raw from jsonb_array_elements_text(p_body -> p_key) x;
  else
    v_raw := string_to_array(coalesce(p_body ->> p_key, ''), ',');
  end if;
  foreach v_item in array coalesce(v_raw, '{}') loop
    v_item := nullif(btrim(regexp_replace(v_item, '\s+', ' ', 'g')), '');
    if v_item is not null and not v_item = any (v_out) then
      if length(v_item) > p_item_max then perform nexora_admin.fail(format('Each of the %s must be at most %s characters.', p_label, p_item_max)); end if;
      v_out := v_out || v_item;
    end if;
  end loop;
  if cardinality(v_out) > p_max_items then perform nexora_admin.fail(format('At most %s %s.', p_max_items, p_label)); end if;
  return v_out;
end $$;

create or replace function nexora_admin.j_audience(p_body jsonb)
returns text[] language plpgsql stable as $$
declare v text[] := (select coalesce(array_agg(lower(x)), '{}') from unnest(nexora_admin.j_list(p_body, 'audience', 3, 10, 'audiences')) x);
begin
  if cardinality(v) = 0 or not v <@ array['students', 'teachers', 'parents'] then
    perform nexora_admin.fail('Choose who should see this: students, teachers and/or parents.');
  end if;
  return v;
end $$;

create or replace function nexora_admin.j_card(p_body jsonb, p_key text default 'card_uid')
returns text language plpgsql stable as $$
declare
  v_raw text := btrim(coalesce(p_body ->> p_key, ''));
  v text := upper(regexp_replace(v_raw, '[^a-fA-F0-9]', '', 'g'));
begin
  if v_raw <> '' and v !~ '^[0-9A-F]{8,20}$' then perform nexora_admin.fail('A card UID is 8 to 20 hex characters, for example 39C38E02.'); end if;
  return nullif(v, '');
end $$;

-- A bcrypt hash made in the administrator's browser (cost 10 to 12).
create or replace function nexora_admin.j_bcrypt(p_body jsonb, p_key text)
returns text language plpgsql stable as $$
declare v text := p_body ->> p_key;
begin
  if v is null or v !~ '^\$2[aby]\$1[0-2]\$[./A-Za-z0-9]{53}$' then perform nexora_admin.fail('The password could not be prepared. Reload the page and try again.'); end if;
  return v;
end $$;

-- Rows of a query as a JSON array.
create or replace function nexora_admin.rows(p_sql text, variadic p_args text[] default '{}')
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  execute format('select coalesce(jsonb_agg(q), ''[]''::jsonb) from (%s) q', p_sql) into v
    using p_args[1], p_args[2], p_args[3], p_args[4], p_args[5], p_args[6];
  return v;
end $$;

create or replace function nexora_admin.school_today()
returns date language sql stable as $$ select (now() at time zone 'Asia/Kolkata')::date $$;

-- ===========================================================================
-- 2. Roles
-- ===========================================================================
create table if not exists nexora_admin.admin_roles (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (length(btrim(name)) between 2 and 60),
  description text check (description is null or length(description) <= 300),
  permissions text[] not null default '{}',
  built_in boolean not null default false,
  created_at timestamptz not null default now()
);

insert into nexora_admin.admin_roles (name, description, permissions, built_in) values
  ('Principal', 'Everything except managing administrators.', '{students,teachers,parents,attendance,content,notifications,reports,settings,security,data}', true),
  ('Vice Principal', 'Day-to-day school management and reports.', '{students,teachers,parents,attendance,content,notifications,reports,data}', true),
  ('Office Staff', 'Student and parent records, attendance and notices.', '{students,parents,attendance,content,notifications}', true),
  ('Accountant', 'Reads reports and records.', '{reports,data}', true),
  ('IT Administrator', 'Settings, security logs and sessions.', '{settings,security}', true)
on conflict (name) do nothing;

alter table nexora_admin.accounts add column if not exists role_id uuid references nexora_admin.admin_roles(id) on delete set null;
alter table nexora_admin.accounts add column if not exists login_lookup text;
create unique index if not exists accounts_login_lookup_key on nexora_admin.accounts (login_lookup) where login_lookup is not null;

-- Features a teacher role can switch on. The teacher portal hides the rest,
-- and the restrictive policies below refuse them in the database.
create table if not exists nexora_admin.teacher_roles (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (length(btrim(name)) between 2 and 60),
  description text check (description is null or length(description) <= 300),
  features text[] not null default '{}',
  all_classes boolean not null default false,
  built_in boolean not null default false,
  created_at timestamptz not null default now()
);

insert into nexora_admin.teacher_roles (name, description, features, all_classes, built_in) values
  ('Head of Department', 'Every feature, every class.', '{students_view,students_manage,attendance,rfid,assignments,marks,exams,timetable,notifications,analytics}', true, true),
  ('Class Teacher', 'Runs their own classes: students, attendance, homework, marks and exams.', '{students_view,students_manage,attendance,assignments,marks,exams,notifications,analytics}', false, true),
  ('Subject Teacher', 'Homework, marks and exams for their classes; reads students and attendance.', '{students_view,assignments,marks,exams,analytics}', false, true)
on conflict (name) do nothing;

alter table nexora_admin.teachers add column if not exists role_id uuid references nexora_admin.teacher_roles(id) on delete set null;

-- ===========================================================================
-- 3. Teacher roles in the database (restrictive policies)
-- ===========================================================================
-- The signed-in teacher's role, or null when they are not limited (the shared
-- teacher account, school admins, and teachers without a role).
create or replace function public.nexora_teacher_scope()
returns table (features text[], all_classes boolean, classes text[])
language sql stable security definer set search_path = public, pg_temp as $$
  select r.features, r.all_classes, t.classes
  from nexora_admin.teachers t join nexora_admin.teacher_roles r on r.id = t.role_id
  where t.auth_user_id = auth.uid() and t.active
  limit 1;
$$;

create or replace function public.nexora_teacher_can(p_feature text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (select 1 from public.nexora_teacher_scope())
      or exists (select 1 from public.nexora_teacher_scope() s where p_feature = any (s.features));
$$;

create or replace function public.nexora_teacher_class_ok(p_class text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (select 1 from public.nexora_teacher_scope())
      or exists (select 1 from public.nexora_teacher_scope() s where s.all_classes or p_class = any (s.classes));
$$;

create or replace function public.nexora_teacher_code_ok(p_student_code text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (select 1 from public.nexora_teacher_scope())
      or exists (select 1 from public.students s where s.student_code = p_student_code and public.nexora_teacher_class_ok(s.class_name));
$$;

create or replace function public.nexora_teacher_student_ok(p_student_id bigint)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (select 1 from public.nexora_teacher_scope())
      or exists (select 1 from public.students s where s.id = p_student_id and public.nexora_teacher_class_ok(s.class_name));
$$;

-- For the teacher portal: what to show.
create or replace function public.nexora_my_teacher_access()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when not public.is_auraway_teacher() then jsonb_build_object('teacher', false)
    when exists (select 1 from public.nexora_teacher_scope()) then (
      select jsonb_build_object('teacher', true, 'limited', true, 'role', r.name, 'features', r.features,
                                'all_classes', r.all_classes, 'classes', t.classes, 'name', t.full_name)
      from nexora_admin.teachers t join nexora_admin.teacher_roles r on r.id = t.role_id
      where t.auth_user_id = auth.uid() limit 1)
    else jsonb_build_object('teacher', true, 'limited', false)
  end;
$$;

do $$
declare
  r record;
begin
  -- (table, command, using, with check)
  for r in select * from (values
    ('students', 'select', 'public.nexora_teacher_class_ok(class_name)', null),
    ('students', 'insert', null, 'public.nexora_teacher_can(''students_manage'') and public.nexora_teacher_class_ok(class_name)'),
    ('students', 'update', 'public.nexora_teacher_can(''students_manage'') and public.nexora_teacher_class_ok(class_name)', 'public.nexora_teacher_class_ok(class_name)'),
    ('students', 'delete', 'public.nexora_teacher_can(''students_manage'') and public.nexora_teacher_class_ok(class_name)', null),
    ('attendance_records', 'select', 'public.nexora_teacher_code_ok(student_code)', null),
    ('attendance_records', 'insert', null, 'public.nexora_teacher_can(''attendance'') and public.nexora_teacher_code_ok(student_code)'),
    ('attendance_records', 'update', 'public.nexora_teacher_can(''attendance'') and public.nexora_teacher_code_ok(student_code)', 'public.nexora_teacher_code_ok(student_code)'),
    ('attendance_records', 'delete', 'public.nexora_teacher_can(''attendance'') and public.nexora_teacher_code_ok(student_code)', null),
    ('student_marks', 'select', 'public.nexora_teacher_student_ok(student_id)', null),
    ('student_marks', 'insert', null, 'public.nexora_teacher_can(''marks'') and public.nexora_teacher_student_ok(student_id)'),
    ('student_marks', 'update', 'public.nexora_teacher_can(''marks'') and public.nexora_teacher_student_ok(student_id)', 'public.nexora_teacher_student_ok(student_id)'),
    ('student_marks', 'delete', 'public.nexora_teacher_can(''marks'') and public.nexora_teacher_student_ok(student_id)', null),
    ('student_rfid_cards', 'insert', null, 'public.nexora_teacher_can(''rfid'')'),
    ('student_rfid_cards', 'update', 'public.nexora_teacher_can(''rfid'')', 'public.nexora_teacher_can(''rfid'')'),
    ('student_rfid_cards', 'delete', 'public.nexora_teacher_can(''rfid'')', null),
    ('assignments', 'insert', null, 'public.nexora_teacher_can(''assignments'')'),
    ('assignments', 'update', 'public.nexora_teacher_can(''assignments'')', 'public.nexora_teacher_can(''assignments'')'),
    ('assignments', 'delete', 'public.nexora_teacher_can(''assignments'')', null),
    ('nexora_exams', 'insert', null, 'public.nexora_teacher_can(''exams'') or public.current_student_id() is not null'),
    ('nexora_exams', 'update', 'public.nexora_teacher_can(''exams'') or public.current_student_id() is not null', 'true'),
    ('nexora_exams', 'delete', 'public.nexora_teacher_can(''exams'') or public.current_student_id() is not null', null),
    ('pulse_timetable', 'insert', null, 'public.nexora_teacher_can(''timetable'')'),
    ('pulse_timetable', 'update', 'public.nexora_teacher_can(''timetable'')', 'public.nexora_teacher_can(''timetable'')'),
    ('pulse_timetable', 'delete', 'public.nexora_teacher_can(''timetable'')', null),
    ('attendance_settings', 'update', 'public.nexora_teacher_can(''rfid'')', 'public.nexora_teacher_can(''rfid'')')
  ) as p(tbl, cmd, using_expr, check_expr) loop
    if to_regclass('public.' || r.tbl) is null then continue; end if;
    execute format('drop policy if exists %I on public.%I', 'nexora_role_' || r.cmd, r.tbl);
    execute format('create policy %I on public.%I as restrictive for %s to authenticated%s%s',
      'nexora_role_' || r.cmd, r.tbl, r.cmd,
      case when r.using_expr is not null then ' using (' || r.using_expr || ')' else '' end,
      case when r.check_expr is not null then ' with check (' || r.check_expr || ')' else '' end);
  end loop;
end $$;

grant execute on function public.nexora_teacher_scope(), public.nexora_teacher_can(text), public.nexora_teacher_class_ok(text),
  public.nexora_teacher_code_ok(text), public.nexora_teacher_student_ok(bigint), public.nexora_my_teacher_access() to authenticated;

-- ===========================================================================
-- 4. Sessions, permissions, audit
-- ===========================================================================
create or replace function nexora_admin.limits()
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'idle', least(240, greatest(5, coalesce((s.value ->> 'session_idle_minutes')::int, 30))),
    'max_hours', least(24, greatest(1, coalesce((s.value ->> 'session_max_hours')::int, 8))),
    'lock_after', least(20, greatest(3, coalesce((s.value ->> 'lockout_threshold')::int, 5))),
    'lock_minutes', least(1440, greatest(5, coalesce((s.value ->> 'lockout_minutes')::int, 30))),
    'step_up', least(30, greatest(1, coalesce((s.value ->> 'step_up_minutes')::int, 5))))
  from (select coalesce((select value from nexora_admin.settings where key = 'security'), '{}'::jsonb) as value) s;
$$;

create or replace function nexora_admin.all_permissions()
returns text[] language sql immutable as $$
  select '{students,teachers,parents,attendance,content,notifications,reports,settings,security,data}'::text[];
$$;

create or replace function nexora_admin.event(p_kind text, p_account uuid default null, p_detail text default null)
returns void language sql as $$
  insert into nexora_admin.security_events (kind, account_id, detail) values (p_kind, p_account, p_detail);
$$;

create or replace function nexora_admin.audit(p_ctx jsonb, p_action text, p_type text, p_target text, p_summary text, p_details jsonb default null)
returns void language sql as $$
  insert into nexora_admin.audit_log (account_id, actor_name, action, target_type, target_id, summary, details)
  values ((p_ctx ->> 'account_id')::uuid, p_ctx ->> 'name', p_action, p_type, p_target, p_summary, p_details);
$$;

create or replace function nexora_admin.need(p_ctx jsonb, p_permission text)
returns void language plpgsql as $$
begin
  if not ((p_ctx ->> 'is_primary')::boolean or p_permission = any (array(select jsonb_array_elements_text(p_ctx -> 'permissions')))) then
    perform nexora_admin.fail('Your administrator role does not have access to this section.', 'forbidden');
  end if;
end $$;

create or replace function nexora_admin.need_primary(p_ctx jsonb)
returns void language plpgsql as $$
begin
  if not (p_ctx ->> 'is_primary')::boolean then perform nexora_admin.fail('Only the primary administrator can do this.', 'forbidden'); end if;
end $$;

create or replace function nexora_admin.need_step_up(p_ctx jsonb)
returns void language plpgsql as $$
begin
  if not (p_ctx ->> 'stepped_up')::boolean then perform nexora_admin.fail('Enter your secret code again to confirm this action.', 'step_up_required'); end if;
end $$;

create or replace function nexora_admin.account_json(p_account uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object('id', a.id, 'display_name', a.display_name, 'is_primary', a.is_primary,
    'role', case when a.is_primary then 'Primary administrator' else r.name end,
    'permissions', case when a.is_primary then to_jsonb(nexora_admin.all_permissions()) else to_jsonb(coalesce(r.permissions, '{}')) end)
  from nexora_admin.accounts a left join nexora_admin.admin_roles r on r.id = a.role_id where a.id = p_account;
$$;

-- ===========================================================================
-- 5. Sign-in (three steps). Refusals are returned, not raised, so the failure
--    counters and security events are kept.
-- ===========================================================================
create or replace function nexora_admin.guard_flood()
returns boolean language sql stable as $$
  -- No per-address limit is possible here, so the whole sign-in slows down
  -- when there are many failures: at most 30 wrong answers a minute.
  select count(*) >= 30 from nexora_admin.security_events
  where kind like 'failed%' and created_at > now() - interval '1 minute';
$$;

create or replace function nexora_admin.auth_school(p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_code text := upper(btrim(coalesce(p_body ->> 'school_code', '')));
  v_hash text := (select value ->> 'hash' from nexora_admin.settings where key = 'school_code');
  v_token text;
begin
  if nexora_admin.guard_flood() then return nexora_admin.err('Too many wrong codes right now. Please wait a minute and try again.', 'too_many_attempts'); end if;
  if v_hash is null or v_hash not like 'sha256i$%' then
    return nexora_admin.err('The Admin Hub has not been set up yet. Ask the system administrator to run the admin setup.', 'not_configured');
  end if;
  if length(v_code) not between 4 and 100 or not nexora_admin.check_code(v_code, v_hash) then
    perform nexora_admin.event('failed_school_code');
    return nexora_admin.err('That code is not correct.', 'invalid_code');
  end if;
  v_token := encode(nexora_admin.random_bytes(32), 'hex');
  delete from nexora_admin.challenges where expires_at <= now();
  insert into nexora_admin.challenges (token_hash, stage, expires_at) values (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), 1, now() + interval '5 minutes');
  return jsonb_build_object('challenge', v_token, 'expires_in', 300);
end $$;

create or replace function nexora_admin.take_challenge(p_token text, p_stage integer)
returns nexora_admin.challenges language sql as $$
  select * from nexora_admin.challenges
  where token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex') and expires_at > now() and stage = p_stage
  for update;
$$;

create or replace function nexora_admin.spend_try(p_challenge uuid)
returns boolean language plpgsql as $$
declare v_attempts smallint;
begin
  update nexora_admin.challenges set attempts = attempts + 1 where id = p_challenge returning attempts into v_attempts;
  if v_attempts >= 3 then
    delete from nexora_admin.challenges where id = p_challenge;
    return true;
  end if;
  return false;
end $$;

create or replace function nexora_admin.auth_login(p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_challenge nexora_admin.challenges;
  v_account uuid;
begin
  if nexora_admin.guard_flood() then return nexora_admin.err('Too many wrong codes right now. Please wait a minute and try again.', 'too_many_attempts'); end if;
  v_challenge := nexora_admin.take_challenge(p_body ->> 'challenge', 1);
  if v_challenge.id is null then return nexora_admin.err('Your sign-in has expired. Start again with the school code.', 'challenge_expired'); end if;
  select id into v_account from nexora_admin.accounts
  where login_lookup = nexora_admin.lookup_hash(left(coalesce(p_body ->> 'login_code', ''), 60)) and active;
  if v_account is null then
    perform nexora_admin.event('failed_login_code');
    if nexora_admin.spend_try(v_challenge.id) then
      return nexora_admin.err('Too many wrong codes. Start again with the school code.', 'challenge_expired');
    end if;
    return nexora_admin.err('That code is not correct.', 'invalid_code');
  end if;
  update nexora_admin.challenges set stage = 2, account_id = v_account, attempts = 0 where id = v_challenge.id;
  return jsonb_build_object('challenge', p_body ->> 'challenge', 'stage', 2);
end $$;

create or replace function nexora_admin.auth_secret(p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_challenge nexora_admin.challenges;
  v_account nexora_admin.accounts;
  v_limits jsonb := nexora_admin.limits();
  v_token text;
  v_expires timestamptz;
begin
  if nexora_admin.guard_flood() then return nexora_admin.err('Too many wrong codes right now. Please wait a minute and try again.', 'too_many_attempts'); end if;
  v_challenge := nexora_admin.take_challenge(p_body ->> 'challenge', 2);
  if v_challenge.id is null then return nexora_admin.err('Your sign-in has expired. Start again with the school code.', 'challenge_expired'); end if;
  select * into v_account from nexora_admin.accounts where id = v_challenge.account_id for update;
  if v_account.id is null or not v_account.active or v_account.locked_until > now() then
    delete from nexora_admin.challenges where id = v_challenge.id;
    perform nexora_admin.event(case when v_account.locked_until > now() then 'locked_sign_in' else 'inactive_sign_in' end, v_account.id);
    return case when v_account.locked_until > now()
      then nexora_admin.err('This administrator account is locked after too many wrong codes. Try again later or ask the primary administrator.', 'account_locked')
      else nexora_admin.err('That code is not correct.', 'invalid_code') end;
  end if;
  if not nexora_admin.check_code(btrim(coalesce(p_body ->> 'secret_code', '')), v_account.secret_code_hash) then
    perform nexora_admin.event('failed_secret_code', v_account.id);
    if v_account.failed_attempts + 1 >= (v_limits ->> 'lock_after')::int then
      update nexora_admin.accounts set failed_attempts = 0, locked_until = now() + make_interval(mins => (v_limits ->> 'lock_minutes')::int) where id = v_account.id;
      delete from nexora_admin.challenges where id = v_challenge.id;
      perform nexora_admin.event('account_locked', v_account.id, (v_account.failed_attempts + 1) || ' wrong secret codes');
      return nexora_admin.err(format('Too many wrong secret codes. This account is locked for %s minutes.', v_limits ->> 'lock_minutes'), 'account_locked');
    end if;
    update nexora_admin.accounts set failed_attempts = failed_attempts + 1 where id = v_account.id;
    if nexora_admin.spend_try(v_challenge.id) then
      return nexora_admin.err('Too many wrong codes. Start again with the school code.', 'challenge_expired');
    end if;
    return nexora_admin.err('That code is not correct.', 'invalid_code');
  end if;

  v_token := encode(nexora_admin.random_bytes(32), 'hex');
  v_expires := now() + make_interval(hours => (v_limits ->> 'max_hours')::int);
  delete from nexora_admin.challenges where id = v_challenge.id;
  delete from nexora_admin.sessions where expires_at <= now() or last_seen_at < now() - interval '1 day';
  insert into nexora_admin.sessions (account_id, token_hash, expires_at, step_up_at)
  values (v_account.id, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), v_expires, now());
  update nexora_admin.accounts set failed_attempts = 0, locked_until = null, last_login_at = now() where id = v_account.id;
  perform nexora_admin.event('sign_in', v_account.id);
  return jsonb_build_object('token', v_token, 'expires_at', floor(extract(epoch from v_expires) * 1000),
    'idle_minutes', (v_limits ->> 'idle')::int, 'admin', nexora_admin.account_json(v_account.id));
end $$;

-- The caller's session as a context object, or an error object. Touches
-- last_seen_at; ends sessions that are idle, too old or whose account changed.
create or replace function nexora_admin.authenticate(p_token text)
returns jsonb language plpgsql as $$
declare
  v_limits jsonb := nexora_admin.limits();
  v record;
begin
  if coalesce(p_token, '') !~ '^[0-9a-f]{64}$' then return nexora_admin.err('Please sign in to the Admin Hub.', 'admin_session_required'); end if;
  select s.id as session_id, s.expires_at > now() as live,
         s.last_seen_at > now() - make_interval(mins => (v_limits ->> 'idle')::int) as fresh,
         s.step_up_at > now() - make_interval(mins => (v_limits ->> 'step_up')::int) as stepped_up,
         a.id, a.display_name, a.is_primary, a.active, a.locked_until > now() as locked
  into v
  from nexora_admin.sessions s join nexora_admin.accounts a on a.id = s.account_id
  where s.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  if v.session_id is null then return nexora_admin.err('Please sign in to the Admin Hub.', 'admin_session_required'); end if;
  if not v.live or not v.fresh or not v.active or coalesce(v.locked, false) then
    delete from nexora_admin.sessions where id = v.session_id;
    perform nexora_admin.event('session_expired', v.id, case when not v.live then 'max age' when not v.fresh then 'idle' else 'account disabled' end);
    return nexora_admin.err('Your Admin Hub session has ended. Please sign in again.', 'admin_session_expired');
  end if;
  update nexora_admin.sessions set last_seen_at = now() where id = v.session_id;
  return nexora_admin.account_json(v.id) - 'id' || jsonb_build_object(
    'account_id', v.id, 'name', v.display_name, 'session_id', v.session_id,
    'stepped_up', coalesce(v.stepped_up, false), 'limits', v_limits);
end $$;

create or replace function nexora_admin.step_up(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_account nexora_admin.accounts;
  v_limits jsonb := p_ctx -> 'limits';
begin
  select * into v_account from nexora_admin.accounts where id = (p_ctx ->> 'account_id')::uuid for update;
  if not nexora_admin.check_code(btrim(coalesce(p_body ->> 'secret_code', '')), v_account.secret_code_hash) then
    perform nexora_admin.event('failed_step_up', v_account.id);
    if v_account.failed_attempts + 1 >= (v_limits ->> 'lock_after')::int then
      update nexora_admin.accounts set failed_attempts = 0, locked_until = now() + make_interval(mins => (v_limits ->> 'lock_minutes')::int) where id = v_account.id;
      delete from nexora_admin.sessions where account_id = v_account.id;
      perform nexora_admin.event('account_locked', v_account.id, 'wrong confirmations');
      return nexora_admin.err('Too many wrong secret codes. You have been signed out and the account is locked for a while.', 'admin_session_expired');
    end if;
    update nexora_admin.accounts set failed_attempts = failed_attempts + 1 where id = v_account.id;
    return nexora_admin.err('That code is not correct.', 'invalid_code');
  end if;
  update nexora_admin.accounts set failed_attempts = 0 where id = v_account.id;
  update nexora_admin.sessions set step_up_at = now() where id = (p_ctx ->> 'session_id')::uuid;
  perform nexora_admin.event('step_up', v_account.id);
  return jsonb_build_object('ok', true, 'valid_minutes', (v_limits ->> 'step_up')::int);
end $$;

commit;

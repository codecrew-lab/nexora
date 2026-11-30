-- NEXORA two-stage RFID attendance (Full Day / Half Day)
--
-- A morning tap records the arrival and marks the student HALF DAY PRESENT -
-- PENDING. A second tap inside the afternoon verification window (default
-- 13:00 to 13:10 IST, both minutes included) upgrades the day to FULL DAY
-- PRESENT. Pending days become HALF DAY PRESENT once the window has closed,
-- and students with no morning tap are marked Absent at the final cut-off.
--
-- What this adds:
--   * attendance_records.day_status       pending / half_day / full_day (Present rows only)
--   * attendance_records.afternoon_*      the afternoon tap time and reader
--   * attendance_records.finalized_at     when the finalizer closed a pending day
--   * attendance_records.source 'auto'    Absent rows written by the finalizer
--   * attendance_settings                 the time windows, school days and an on/off switch
--   * rfid_scan_events.stage              morning / afternoon, and new results
--   * record_rfid_scan()                  now two-stage; same signature and reply shape
--   * finalize_attendance()               run every minute by the NEXORA server
--
-- Safety: additive and idempotent. No attendance row is deleted. `status` keeps
-- its values (Present / Absent / Leave), so every existing portal, report and
-- notification keeps working. Older Present rows keep day_status = null and are
-- shown as plain "Present"; only today's RFID rows are moved to pending.

begin;

-- ---------------------------------------------------------------------------
-- 1. Attendance columns
-- ---------------------------------------------------------------------------
alter table public.attendance_records
  add column if not exists day_status text,
  add column if not exists afternoon_scanned_at timestamptz,
  add column if not exists afternoon_device_id text,
  add column if not exists finalized_at timestamptz;

do $$
begin
  alter table public.attendance_records
    add constraint attendance_records_day_status_check
    check (day_status is null or day_status in ('pending', 'half_day', 'full_day'));
exception when duplicate_object then null;
end $$;

alter table public.attendance_records drop constraint if exists attendance_records_source_check;
alter table public.attendance_records
  add constraint attendance_records_source_check check (source in ('manual', 'rfid', 'auto'));

create index if not exists attendance_records_pending_idx
  on public.attendance_records (attendance_date) where day_status = 'pending';

-- Keeps day_status consistent with status, whoever writes the row, and records
-- which teacher last changed a decision. A row a teacher has touched
-- (marked_by set) is never changed by a later card tap.
create or replace function public.attendance_records_day_status()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
begin
  if new.status is distinct from 'Present' then
    new.day_status := null;
  elsif new.day_status is null then
    -- A teacher marking Present by hand means the whole day unless they say otherwise.
    new.day_status := 'full_day';
  end if;

  if tg_op = 'UPDATE' and v_user is not null
     and (new.status is distinct from old.status or new.day_status is distinct from old.day_status) then
    new.marked_by := v_user;
  end if;
  return new;
end;
$$;

revoke all on function public.attendance_records_day_status() from public, anon, authenticated;

drop trigger if exists attendance_records_day_status on public.attendance_records;
create trigger attendance_records_day_status
  before insert or update on public.attendance_records
  for each row execute function public.attendance_records_day_status();

-- ---------------------------------------------------------------------------
-- 2. Settings
-- ---------------------------------------------------------------------------
alter table public.attendance_settings
  add column if not exists two_stage_enabled boolean not null default true,
  add column if not exists morning_start time not null default '07:00',
  add column if not exists morning_end time not null default '12:30',
  add column if not exists afternoon_start time not null default '13:00',
  add column if not exists afternoon_end time not null default '13:10',
  add column if not exists absent_at time not null default '13:15',
  -- ISO weekdays (1 = Monday ... 7 = Sunday) on which absentees are marked.
  add column if not exists school_days smallint[] not null default '{1,2,3,4,5}',
  -- Set by finalize_attendance(); stops a deleted auto-Absent from coming back.
  add column if not exists last_absent_run date;

do $$
begin
  alter table public.attendance_settings
    add constraint attendance_settings_windows_check check (
      morning_start < morning_end
      and morning_end <= afternoon_start
      and afternoon_start <= afternoon_end
      and absent_at >= morning_end
      and school_days <@ array[1,2,3,4,5,6,7]::smallint[]
    );
exception when duplicate_object then null;
end $$;

-- The finalizer's bookkeeping column is not something teachers edit.
revoke update on table public.attendance_settings from authenticated;
grant update (late_after, updated_at, updated_by, two_stage_enabled, morning_start, morning_end,
              afternoon_start, afternoon_end, absent_at, school_days)
  on table public.attendance_settings to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Scan log
-- ---------------------------------------------------------------------------
alter table public.rfid_scan_events
  add column if not exists stage text;

alter table public.rfid_scan_events drop constraint if exists rfid_scan_events_result_check;
alter table public.rfid_scan_events
  add constraint rfid_scan_events_result_check check (result in (
    'present_marked',     -- morning tap recorded (pending), or the single tap when two-stage is off
    'full_day_marked',    -- afternoon tap inside the window: upgraded to full day
    'afternoon_late',     -- afternoon tap after the window: stays half day
    'already_marked',     -- duplicate tap, or a teacher's decision that a tap does not change
    'no_morning_tap',     -- afternoon tap without a morning record
    'outside_window',     -- tap outside every window, nothing recorded
    'unregistered_card',
    'student_unavailable'));

do $$
begin
  alter table public.rfid_scan_events
    add constraint rfid_scan_events_stage_check check (stage is null or stage in ('morning', 'afternoon'));
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Helpers
-- ---------------------------------------------------------------------------
create or replace function public.attendance_minute_ist(p_at timestamptz)
returns time
language sql
immutable
set search_path = public, pg_temp
as $$
  select date_trunc('minute', p_at at time zone 'Asia/Kolkata')::time;
$$;

-- Has the afternoon window of this school date closed, as of p_now?
create or replace function public.attendance_window_closed(p_date date, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select (p_now at time zone 'Asia/Kolkata')::date > p_date
      or ((p_now at time zone 'Asia/Kolkata')::date = p_date
          and public.attendance_minute_ist(p_now)
              > coalesce((select afternoon_end from public.attendance_settings limit 1), time '13:10'));
$$;

-- The label every portal shows. Kept in step with attendance-utils.js.
create or replace function public.attendance_display_status(p_status text, p_day_status text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_status = 'Present' and p_day_status = 'full_day' then 'Full Day Present'
    when p_status = 'Present' and p_day_status = 'half_day' then 'Half Day Present'
    when p_status = 'Present' and p_day_status = 'pending' then 'Half Day Present - Pending'
    else coalesce(p_status, 'Absent')
  end;
$$;

revoke all on function public.attendance_minute_ist(timestamptz) from public, anon, authenticated;
revoke all on function public.attendance_window_closed(date, timestamptz) from public, anon, authenticated;
grant execute on function public.attendance_display_status(text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Card taps
-- ---------------------------------------------------------------------------
-- record_rfid_scan_at() holds the logic, with "now" passed in so the rules can
-- be tested at any time of day. The reader endpoint calls record_rfid_scan().
--
-- The reply keeps the v2 shape. `result` only uses values the v2.0 reader
-- firmware already understands (present_marked, already_marked, ...), plus
-- not_recorded; `outcome` carries the precise result for v2.1 readers:
--   tap time (IST minute)            existing record           outcome
--   morning window                   none / auto Absent        present_marked  (pending)
--   morning window                   any other                 already_marked
--   afternoon window                 pending                   full_day_marked
--   afternoon window                 half day set by finalizer full_day_marked  (late-synced tap)
--   after the afternoon window       pending                   afternoon_late  (half day)
--   afternoon or later               none / auto Absent        no_morning_tap  (nothing recorded)
--   anywhere else                    none                      outside_window  (nothing recorded)
-- A teacher's Absent, Leave or edited day is never changed by a tap.
create or replace function public.record_rfid_scan_at(
  p_card_uid text,
  p_device_id text,
  p_scanned_at timestamptz,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := upper(regexp_replace(coalesce(p_card_uid, ''), '[^0-9A-Fa-f]', '', 'g'));
  v_device text := public.rfid_normalise_device_id(p_device_id);
  v_now timestamptz := coalesce(p_now, now());
  v_scanned timestamptz := coalesce(p_scanned_at, p_now, now());
  v_settings public.attendance_settings%rowtype;
  v_two_stage boolean;
  v_date date;
  v_minute time;
  v_late boolean;
  v_student_id bigint;
  v_code text;
  v_name text;
  v_class text;
  v_rec public.attendance_records%rowtype;
  v_has_rec boolean := false;
  v_replaceable boolean;
  v_stage text;
  v_outcome text;
  v_result text;
  v_day text;
  v_afternoon timestamptz;
begin
  if v_uid !~ '^[0-9A-F]{8,20}$' then
    raise exception 'Invalid card UID format.' using errcode = '22023';
  end if;

  -- Offline replays carry the original tap time. Tolerate small clock drift,
  -- never accept future taps, and drop anything older than a week.
  if v_scanned > v_now then
    v_scanned := v_now;
  end if;
  if v_scanned < v_now - interval '7 days' then
    return jsonb_build_object('result', 'scan_too_old', 'outcome', 'scan_too_old', 'scanned_at', v_scanned);
  end if;

  select * into v_settings from public.attendance_settings limit 1;
  v_two_stage := coalesce(v_settings.two_stage_enabled, true);
  v_date := (v_scanned at time zone 'Asia/Kolkata')::date;
  v_minute := public.attendance_minute_ist(v_scanned);
  v_late := public.attendance_is_late(v_scanned);

  insert into public.rfid_devices (device_id, last_seen_at, last_scan_at)
  values (v_device, v_now, v_now)
  on conflict (device_id) do update
    set last_seen_at = excluded.last_seen_at,
        last_scan_at = excluded.last_scan_at;

  select c.student_id into v_student_id
  from public.student_rfid_cards c
  where c.card_uid = v_uid and c.active
  limit 1;

  if v_student_id is null then
    insert into public.rfid_scan_events (card_uid, device_id, result, attendance_date, scanned_at)
    values (v_uid, v_device, 'unregistered_card', v_date, v_scanned);
    return jsonb_build_object(
      'result', 'unregistered_card',
      'outcome', 'unregistered_card',
      'card_uid', v_uid,
      'attendance_date', v_date,
      'scanned_at', v_scanned
    );
  end if;

  select s.student_code, s.student_name, s.class_name
    into v_code, v_name, v_class
  from public.students s
  where s.id = v_student_id;

  if v_code is null or btrim(v_code) = '' then
    insert into public.rfid_scan_events (card_uid, device_id, student_id, result, attendance_date, scanned_at)
    values (v_uid, v_device, v_student_id, 'student_unavailable', v_date, v_scanned);
    return jsonb_build_object('result', 'student_unavailable', 'outcome', 'student_unavailable', 'attendance_date', v_date);
  end if;

  -- Which stage the tap belongs to, by the tap's own time.
  if not v_two_stage then
    v_stage := 'morning';
  elsif v_minute between v_settings.morning_start and v_settings.morning_end then
    v_stage := 'morning';
  elsif v_minute >= v_settings.afternoon_start then
    v_stage := 'afternoon';
  else
    v_stage := null;
  end if;

  -- Lock today's record, if any, so two readers cannot race on it.
  select * into v_rec
  from public.attendance_records ar
  where ar.student_code = v_code and ar.attendance_date = v_date
  for update;
  v_has_rec := found;
  -- The finalizer's automatic Absent gives way to a real (late-synced) morning tap.
  v_replaceable := not v_has_rec
    or (v_rec.status = 'Absent' and v_rec.source = 'auto' and v_rec.marked_by is null);

  if v_replaceable then
    if v_stage = 'morning' then
      if not v_two_stage then
        v_day := 'full_day';
      else
        v_day := case when public.attendance_window_closed(v_date, v_now) then 'half_day' else 'pending' end;
        -- Two readers, one offline: an afternoon tap may have arrived before this
        -- morning tap. Honour it if it was inside the window.
        select e.scanned_at into v_afternoon
        from public.rfid_scan_events e
        where e.student_id = v_student_id and e.attendance_date = v_date and e.result = 'no_morning_tap'
          and public.attendance_minute_ist(e.scanned_at) between v_settings.afternoon_start and v_settings.afternoon_end
        order by e.scanned_at
        limit 1;
        if v_afternoon is not null then
          v_day := 'full_day';
        end if;
      end if;

      if v_has_rec then
        update public.attendance_records
        set status = 'Present', day_status = v_day, source = 'rfid', marked_by = null,
            scanned_at = v_scanned, device_id = v_device, is_late = v_late,
            afternoon_scanned_at = v_afternoon,
            finalized_at = case when v_day = 'pending' then null else v_now end
        where id = v_rec.id;
        v_outcome := 'present_marked';
      else
        insert into public.attendance_records
          (student_code, attendance_date, status, marked_by, source, scanned_at, device_id, is_late,
           day_status, afternoon_scanned_at, finalized_at)
        values
          (v_code, v_date, 'Present', null, 'rfid', v_scanned, v_device, v_late,
           v_day, v_afternoon, case when v_day = 'pending' then null else v_now end)
        on conflict (student_code, attendance_date) do nothing;
        -- Lost a race with a simultaneous tap: that one counts.
        v_outcome := case when found then 'present_marked' else 'already_marked' end;
      end if;
    elsif v_stage = 'afternoon' then
      v_outcome := 'no_morning_tap';
    else
      v_outcome := 'outside_window';
    end if;

  elsif v_rec.status <> 'Present' then
    -- A teacher's Absent or Leave.
    v_outcome := 'already_marked';

  elsif v_two_stage and v_stage = 'afternoon'
        and v_minute between v_settings.afternoon_start and v_settings.afternoon_end then
    if v_rec.day_status = 'pending'
       or (v_rec.day_status = 'half_day' and v_rec.marked_by is null and v_rec.source = 'rfid') then
      update public.attendance_records
      set day_status = 'full_day', afternoon_scanned_at = v_scanned, afternoon_device_id = v_device,
          finalized_at = v_now
      where id = v_rec.id;
      v_outcome := 'full_day_marked';
    else
      v_outcome := 'already_marked';
    end if;

  elsif v_two_stage and v_stage = 'afternoon' then
    -- After the deadline: the day stays (or becomes) half day.
    if v_rec.day_status = 'pending' then
      update public.attendance_records
      set day_status = 'half_day', afternoon_scanned_at = v_scanned, afternoon_device_id = v_device,
          finalized_at = v_now
      where id = v_rec.id;
      v_outcome := 'afternoon_late';
    elsif v_rec.day_status = 'half_day' then
      if v_rec.afternoon_scanned_at is null and v_rec.marked_by is null then
        update public.attendance_records
        set afternoon_scanned_at = v_scanned, afternoon_device_id = v_device
        where id = v_rec.id;
      end if;
      v_outcome := 'afternoon_late';
    else
      v_outcome := 'already_marked';
    end if;

  else
    v_outcome := 'already_marked';
  end if;

  select * into v_rec
  from public.attendance_records ar
  where ar.student_code = v_code and ar.attendance_date = v_date;
  v_has_rec := found;

  insert into public.rfid_scan_events
    (card_uid, device_id, student_id, result, attendance_date, scanned_at, is_late, stage)
  values
    (v_uid, v_device, v_student_id, v_outcome, v_date, v_scanned,
     v_late and v_outcome = 'present_marked', v_stage);

  -- What v2.0 readers understand.
  v_result := case v_outcome
    when 'full_day_marked' then 'present_marked'
    when 'afternoon_late' then 'already_marked'
    when 'no_morning_tap' then 'not_recorded'
    when 'outside_window' then 'not_recorded'
    else v_outcome
  end;

  return jsonb_build_object(
    'result', v_result,
    'outcome', v_outcome,
    'stage', v_stage,
    'student_name', coalesce(nullif(btrim(v_name), ''), 'Student'),
    'class_name', v_class,
    'status', case when v_has_rec then v_rec.status else 'Not marked' end,
    'day_status', case when v_has_rec then v_rec.day_status end,
    'display_status', case when v_has_rec
      then public.attendance_display_status(v_rec.status, v_rec.day_status) else 'Not marked' end,
    'attendance_date', v_date,
    'scanned_at', v_scanned,
    'late', v_late and v_outcome = 'present_marked',
    -- For the reader's "tap again" hint, e.g. '13:00-13:10'.
    'afternoon_window', case when v_two_stage
      then left(v_settings.afternoon_start::text, 5) || '-' || left(v_settings.afternoon_end::text, 5) end,
    -- Shown by v2.0 readers for not_recorded (as their error line).
    'error', case v_outcome
      when 'no_morning_tap' then 'No morning tap today'
      when 'outside_window' then 'Outside attendance hours'
    end
  );
end;
$$;

create or replace function public.record_rfid_scan(
  p_card_uid text,
  p_device_id text default null,
  p_scanned_at timestamptz default null
)
returns jsonb
language sql
security definer
set search_path = public, pg_temp
as $$
  select public.record_rfid_scan_at(p_card_uid, p_device_id, p_scanned_at, now());
$$;

-- ---------------------------------------------------------------------------
-- 6. Finalizer (the NEXORA server runs it every minute)
-- ---------------------------------------------------------------------------
--   * pending days whose afternoon window has closed -> half_day
--     (looks back a week, so a server that was down catches up)
--   * at absent_at on a school day: every student with no record today -> Absent
--     (source 'auto'). Once per day; skipped on calendar holidays, and run on
--     a non-school weekday that the calendar marks as a working day.
create or replace function public.finalize_attendance(p_now timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_today date := (v_now at time zone 'Asia/Kolkata')::date;
  v_minute time := public.attendance_minute_ist(v_now);
  v_settings public.attendance_settings%rowtype;
  v_half integer := 0;
  v_absent integer := 0;
  v_school_day boolean;
begin
  select * into v_settings from public.attendance_settings limit 1 for update;
  if not found then
    return jsonb_build_object('half_day', 0, 'absent', 0);
  end if;

  update public.attendance_records
  set day_status = 'half_day', finalized_at = v_now
  where day_status = 'pending'
    and attendance_date >= v_today - 7
    and (attendance_date < v_today or v_minute > v_settings.afternoon_end);
  get diagnostics v_half = row_count;

  if v_settings.two_stage_enabled
     and v_minute >= v_settings.absent_at
     and (v_settings.last_absent_run is null or v_settings.last_absent_run < v_today) then
    v_school_day := extract(isodow from v_today)::smallint = any(v_settings.school_days);
    if exists (select 1 from public.academic_calendar_events c where c.event_date = v_today and c.event_type = 'working_day') then
      v_school_day := true;
    end if;
    if exists (select 1 from public.academic_calendar_events c where c.event_date = v_today and c.event_type = 'holiday') then
      v_school_day := false;
    end if;

    if v_school_day then
      insert into public.attendance_records (student_code, attendance_date, status, marked_by, source)
      select distinct s.student_code, v_today, 'Absent', null::uuid, 'auto'
      from public.students s
      where s.student_code is not null and btrim(s.student_code) <> ''
      on conflict (student_code, attendance_date) do nothing;
      get diagnostics v_absent = row_count;
    end if;

    update public.attendance_settings set last_absent_run = v_today;
  end if;

  return jsonb_build_object('half_day', v_half, 'absent', v_absent, 'date', v_today);
end;
$$;

revoke all on function public.record_rfid_scan(text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.record_rfid_scan_at(text, text, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.finalize_attendance(timestamptz) from public, anon, authenticated;
grant execute on function public.record_rfid_scan(text, text, timestamptz) to service_role;
grant execute on function public.record_rfid_scan_at(text, text, timestamptz, timestamptz) to service_role;
grant execute on function public.finalize_attendance(timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- 7. Today's RFID rows join the two-stage day
-- ---------------------------------------------------------------------------
-- The trigger above would label them full_day on their next write, so set them
-- explicitly: rows from today's morning become pending (or half day once the
-- window has closed); older rows keep day_status = null ("Present").
update public.attendance_records
set day_status = case when public.attendance_window_closed(attendance_date, now()) then 'half_day' else 'pending' end
where day_status is null
  and status = 'Present'
  and source = 'rfid'
  and attendance_date = (now() at time zone 'Asia/Kolkata')::date;

commit;

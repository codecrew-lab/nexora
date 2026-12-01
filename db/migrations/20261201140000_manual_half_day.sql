-- NEXORA: teachers can mark Full Day / Half Day by hand
--
-- attendance_records.day_part: 'full', 'half', or null.
--   null        -> automatic: RFID taps decide (morning + afternoon window =
--                  Full Day, otherwise Half Day); teacher-marked Present = full.
--   full / half -> set by a teacher in the register; wins over the taps.
-- status stays Present / Absent / Leave, so percentages, report cards, parent
-- reports and notifications are unchanged. day_part only counts while the
-- status is Present (the register clears it for Absent / Leave).
--
-- The leaderboard (same function as 20261201130000, only the scoring changes)
-- counts a teacher's Full Day as 1 and Half Day as 0.5.
--
-- Safety: additive and idempotent. Existing rows get null (automatic), so no
-- score or label changes until a teacher sets one.

begin;

alter table public.attendance_records
  add column if not exists day_part text;

do $$
begin
  alter table public.attendance_records
    add constraint attendance_records_day_part_check
    check (day_part is null or day_part in ('full', 'half'));
exception when duplicate_object then null;
end $$;

create or replace function public.attendance_leaderboard(
  p_month date default null,
  p_class_name text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_teacher boolean := public.is_auraway_teacher();
  v_student_id bigint := public.current_student_id();
  v_school uuid := public.current_student_school_id();
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_start date;
  v_end date;
  v_from time;
  v_to time;
  v_enabled boolean;
  v_rows jsonb;
begin
  if not v_teacher and v_student_id is null then
    raise exception 'Only teachers and students can see the leaderboard.' using errcode = '42501';
  end if;

  select coalesce(s.afternoon_from, time '13:00'), coalesce(s.afternoon_to, time '13:10'),
         coalesce(s.leaderboard_for_students, true)
    into v_from, v_to, v_enabled
  from public.attendance_settings s
  limit 1;
  v_from := coalesce(v_from, time '13:00');
  v_to := coalesce(v_to, time '13:10');
  v_enabled := coalesce(v_enabled, true);

  -- Students always get the current month.
  v_start := date_trunc('month', case when v_teacher then coalesce(p_month, v_today) else v_today end)::date;
  v_end := least((v_start + interval '1 month - 1 day')::date, v_today);

  if not v_teacher and not v_enabled then
    return jsonb_build_object('enabled', false, 'month', to_char(v_start, 'YYYY-MM'), 'rows', '[]'::jsonb);
  end if;

  with pupils as (
    select st.id, st.student_code, st.student_name, st.class_name
    from public.students st
    where (v_teacher or st.school_id is not distinct from v_school)
      and (nullif(btrim(p_class_name), '') is null or st.class_name = btrim(p_class_name))
  ),
  taps as (
    select e.student_id, e.attendance_date,
           bool_or(date_trunc('minute', e.scanned_at at time zone 'Asia/Kolkata')::time < v_from) as morning,
           bool_or(date_trunc('minute', e.scanned_at at time zone 'Asia/Kolkata')::time between v_from and v_to) as afternoon
    from public.rfid_scan_events e
    join pupils p on p.id = e.student_id
    where e.attendance_date between v_start and v_end
      and e.result in ('present_marked', 'already_marked')
    group by e.student_id, e.attendance_date
  ),
  scored as (
    select p.id,
           case
             when r.status <> 'Present' then 0::numeric
             when r.day_part = 'full' then 1::numeric
             when r.day_part = 'half' then 0.5
             when r.source <> 'rfid' then 1::numeric
             when coalesce(t.morning and t.afternoon, false) then 1::numeric
             else 0.5
           end as points,
           r.status = 'Present' and r.is_late as late
    from pupils p
    join public.attendance_records r on r.student_code = p.student_code
    left join taps t on t.student_id = p.id and t.attendance_date = r.attendance_date
    where r.attendance_date between v_start and v_end
  ),
  totals as (
    select p.id, p.student_code, p.student_name, p.class_name,
           coalesce(sum(s.points), 0) as score,
           count(*) filter (where s.points = 1) as full_days,
           count(*) filter (where s.points = 0.5) as half_days,
           count(*) filter (where s.late) as late_days
    from pupils p
    left join scored s on s.id = p.id
    group by p.id, p.student_code, p.student_name, p.class_name
  ),
  ranked as (
    select t.*, rank() over (order by t.score desc, t.late_days asc) as position
    from totals t
  )
  select coalesce(jsonb_agg(
           case when v_teacher then
             jsonb_build_object('rank', position, 'student_code', student_code, 'student_name', student_name,
               'class_name', class_name, 'score', score, 'full_days', full_days, 'half_days', half_days,
               'late_days', late_days)
           else
             jsonb_build_object('rank', position, 'student_name', student_name, 'class_name', class_name,
               'score', score, 'is_me', id = v_student_id)
           end
           order by position, student_name), '[]'::jsonb)
    into v_rows
  from ranked;

  return jsonb_build_object(
    'enabled', v_enabled,
    'month', to_char(v_start, 'YYYY-MM'),
    'through', v_end,
    'rows', v_rows
  );
end;
$$;

revoke all on function public.attendance_leaderboard(date, text) from public, anon;
grant execute on function public.attendance_leaderboard(date, text) to authenticated;

commit;

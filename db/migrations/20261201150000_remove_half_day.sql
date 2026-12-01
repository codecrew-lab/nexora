-- NEXORA: remove Full Day / Half Day attendance
--
-- Attendance is back to one tap = Present. This undoes the database side of
-- 20261201120000_afternoon_tap_window.sql and 20261201140000_manual_half_day.sql:
--   attendance_settings.afternoon_from / afternoon_to   dropped
--   attendance_records.day_part                         dropped
--
-- The monthly leaderboard stays. Score per day in the month (IST):
--   Present (RFID or teacher) -> 1
--   Absent / Leave / no record -> 0
-- Ties: fewer late arrivals ranks higher. Teachers get present_days and
-- late_days per student (full_days / half_days are gone).
--
-- Safety: idempotent. status, percentages, report cards, parent reports and
-- notifications never used these columns, so they are unchanged. Teachers'
-- Full Day / Half Day choices are discarded; those days stay Present.

begin;

alter table public.attendance_records
  drop constraint if exists attendance_records_day_part_check,
  drop column if exists day_part;

alter table public.attendance_settings
  drop constraint if exists attendance_settings_afternoon_order,
  drop column if exists afternoon_from,
  drop column if exists afternoon_to;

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
  v_enabled boolean;
  v_rows jsonb;
begin
  if not v_teacher and v_student_id is null then
    raise exception 'Only teachers and students can see the leaderboard.' using errcode = '42501';
  end if;

  select s.leaderboard_for_students into v_enabled
  from public.attendance_settings s
  limit 1;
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
  totals as (
    select p.id, p.student_code, p.student_name, p.class_name,
           count(r.*) filter (where r.status = 'Present') as present_days,
           count(r.*) filter (where r.status = 'Present' and r.is_late) as late_days
    from pupils p
    left join public.attendance_records r
      on r.student_code = p.student_code
     and r.attendance_date between v_start and v_end
    group by p.id, p.student_code, p.student_name, p.class_name
  ),
  ranked as (
    select t.*, rank() over (order by t.present_days desc, t.late_days asc) as position
    from totals t
  )
  select coalesce(jsonb_agg(
           case when v_teacher then
             jsonb_build_object('rank', position, 'student_code', student_code, 'student_name', student_name,
               'class_name', class_name, 'score', present_days, 'present_days', present_days,
               'late_days', late_days)
           else
             jsonb_build_object('rank', position, 'student_name', student_name, 'class_name', class_name,
               'score', present_days, 'is_me', id = v_student_id)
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

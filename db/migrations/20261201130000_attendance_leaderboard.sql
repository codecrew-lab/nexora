-- NEXORA: monthly attendance leaderboard
--
-- Score per day in the month (IST):
--   RFID Present with a morning tap and an afternoon tap  -> 1   (Full Day)
--   RFID Present otherwise                                -> 0.5 (Half Day)
--   Present marked by a teacher                           -> 1
--   Absent / Leave / no record                            -> 0
-- A Full Day needs a tap before afternoon_from and a tap inside the afternoon
-- window (attendance_settings, both minutes included), the same rule as the
-- teacher register. Ties: fewer late arrivals ranks higher.
--
-- Teachers see every student, any month, with Full / Half / Late counts.
-- Students see only the current month, their own school, and only rank, name,
-- class and score, and only while leaderboard_for_students is on.
--
-- Safety: additive and idempotent.

begin;

alter table public.attendance_settings
  add column if not exists leaderboard_for_students boolean not null default true;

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

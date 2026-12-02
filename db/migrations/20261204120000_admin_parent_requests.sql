-- Admin Hub: the Parents section only shows parent requests, the times the
-- parent portal was opened with a student code, newest first. The principal
-- no longer adds or edits parent records there.
create or replace function nexora_admin.a_parent_requests(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_search text := coalesce(nexora_admin.j_text(p_body, 'search', 100, 'Search'), '');
  v_today date := nexora_admin.school_today();
  v_start timestamptz := v_today::timestamp at time zone 'Asia/Kolkata';
begin
  perform nexora_admin.need(p_ctx, 'parents');
  return jsonb_build_object(
    'requests', nexora_admin.rows($q$
      select l.created_at, l.success, l.student_code, s.student_name, s.class_name
      from nexora_admin.parent_access_log l
      left join public.students s on s.student_code = l.student_code
      where $1 = '' or l.student_code ilike '%' || $1 || '%' or coalesce(s.student_name, '') ilike '%' || $1 || '%'
            or coalesce(s.class_name, '') ilike '%' || $1 || '%'
      order by l.created_at desc limit 300 $q$, v_search),
    'today', (select count(*) from nexora_admin.parent_access_log where created_at >= v_start),
    'week', (select count(*) from nexora_admin.parent_access_log where created_at >= v_start - interval '6 days'),
    'failed_today', (select count(*) from nexora_admin.parent_access_log where created_at >= v_start and not success),
    'children_today', (select count(distinct student_code) from nexora_admin.parent_access_log where created_at >= v_start and success));
end $$;

revoke all on function nexora_admin.a_parent_requests(jsonb, jsonb) from public;

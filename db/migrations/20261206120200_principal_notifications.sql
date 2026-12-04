-- NEXORA Principal Hub, part 3: notifications.
--
--   * notify-send: an instant phone notification to students, parents and/or
--     teachers (everyone, chosen classes or chosen students), with a matching
--     notice in the portals for a few days.
--   * Every notification the hub sends gets a delivery record (devices
--     reached, delivered, failed) that the server completes after sending.
--   * Scheduled announcements send their notification when they go live: the
--     server claims due ones with nexora_admin.claim_due_pushes().
--
-- Additive and idempotent.

begin;

alter table public.announcements
  add column if not exists push_requested boolean not null default false,
  add column if not exists pushed_at timestamptz;
create index if not exists announcements_push_due_idx on public.announcements (publish_at) where push_requested and pushed_at is null;

alter table nexora_admin.notifications
  add column if not exists announcement_id bigint references public.announcements(id) on delete set null,
  add column if not exists priority text not null default 'normal',
  add column if not exists sent_by text,
  add column if not exists completed_at timestamptz;

-- Who a push plan reaches. Codes null = everyone in those roles.
create or replace function nexora_admin.push_plan(p_title text, p_body text, p_audience text[], p_classes text[], p_codes text[],
                                                  p_notification bigint, p_announcement bigint default null)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'roles', to_jsonb(array_remove(array[
      case when 'students' = any (p_audience) then 'student' end,
      case when 'parents' = any (p_audience) then 'parent' end,
      case when 'teachers' = any (p_audience) and p_codes is null and p_classes is null then 'teacher' end], null)),
    'codes', case when p_codes is not null then to_jsonb(p_codes)
                  when p_classes is not null then coalesce((select jsonb_agg(student_code) from public.students where archived_at is null and class_name = any (p_classes)), '[]')
                  else null end,
    'title', left(p_title, 80), 'body', left(p_body, 300), 'notification_id', p_notification, 'announcement_id', p_announcement,
    'url_student', 'index.html', 'url_parent', 'parent.html', 'url_teacher', 'teacher.html');
$$;

create or replace function nexora_admin.log_notification(p_ctx jsonb, p_title text, p_message text, p_audience text[], p_target text,
                                                         p_announcement bigint default null, p_priority text default 'normal')
returns bigint language sql as $$
  insert into nexora_admin.notifications (title, message, audience, target, status, created_by, announcement_id, priority, sent_by)
  values (left(p_title, 80), left(p_message, 300),
          case when cardinality(p_audience) = 1 then p_audience[1] else 'all' end, left(p_target, 160), 'pending',
          (p_ctx ->> 'account_id')::uuid, p_announcement, p_priority, p_ctx ->> 'name')
  returning id;
$$;

-- Body: title, message, audience[], target (all | classes | students),
-- class_names[], student_ids[], priority (normal | urgent), keep_days (0-30).
create or replace function nexora_admin.a_notify_send(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
declare
  v_title text := nexora_admin.j_text(p_body, 'title', 80, 'Title', true);
  v_message text := nexora_admin.j_long(p_body, 'message', 300, 'Message');
  v_audience text[] := nexora_admin.j_audience(p_body);
  v_target text := coalesce(nullif(p_body ->> 'target', ''), 'all');
  v_priority text := coalesce(nullif(p_body ->> 'priority', ''), 'normal');
  v_keep int := case when coalesce(p_body ->> 'keep_days', '') ~ '^[0-9]{1,2}$' then least(30, (p_body ->> 'keep_days')::int) else 3 end;
  v_classes text[];
  v_codes text[];
  v_announcement bigint;
  v_notification bigint;
  v_shown text;
begin
  perform nexora_admin.need(p_ctx, 'notifications');
  if v_message is null then perform nexora_admin.fail('Write the message.'); end if;
  if v_priority not in ('normal', 'urgent') then perform nexora_admin.fail('Choose normal or urgent.'); end if;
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
  v_shown := case when v_priority = 'urgent' then '⚠️ ' else '🔔 ' end || v_title;
  if v_keep > 0 then
    insert into public.announcements (title, body, audience, class_names, student_codes, pinned, published, publish_at, expires_at, created_by_name, pushed_at)
    values (v_shown, v_message, v_audience, v_classes, v_codes, v_priority = 'urgent', true, now(), now() + make_interval(days => v_keep), p_ctx ->> 'name', now())
    returning id into v_announcement;
  end if;
  v_notification := nexora_admin.log_notification(p_ctx, v_title, v_message, v_audience,
    case when v_codes is not null then 'STUDENTS:' || cardinality(v_codes) when v_classes is not null then 'CLASSES:' || array_to_string(v_classes, ', ') else 'ALL' end,
    v_announcement, v_priority);
  perform nexora_admin.audit(p_ctx, 'notification.send', 'notification', v_notification::text, format('Sent "%s" to %s (%s)', v_title, array_to_string(v_audience, ', '),
    case when v_codes is not null then cardinality(v_codes) || ' chosen student(s)' when v_classes is not null then array_to_string(v_classes, ', ') else 'whole school' end),
    jsonb_build_object('priority', v_priority, 'portal_days', v_keep));
  return jsonb_build_object('ok', true, 'notification_id', v_notification,
    'push', nexora_admin.push_plan(v_shown, v_message, v_audience, v_classes, v_codes, v_notification, v_announcement) || jsonb_build_object('urgent', v_priority = 'urgent'));
end $$;

create or replace function nexora_admin.a_notifications_overview(p_ctx jsonb, p_body jsonb)
returns jsonb language plpgsql as $$
begin
  perform nexora_admin.need(p_ctx, 'notifications');
  return jsonb_build_object(
    'devices', nexora_admin.rows('select role, count(*)::int as devices from public.push_subscriptions group by role order by role'),
    'prefs', coalesce((select value from nexora_admin.settings where key = 'notifications'), '{}'),
    'totals', (select jsonb_build_object('sent_30d', coalesce(sum(sent), 0), 'devices_30d', coalesce(sum(devices), 0),
        'delivery_rate', round(100.0 * sum(sent) / nullif(sum(devices), 0), 1),
        'scheduled', (select count(*) from public.announcements where push_requested and pushed_at is null and published and publish_at > now()))
      from nexora_admin.notifications where created_at > now() - interval '30 days'),
    'history', nexora_admin.rows($q$ select n.id, n.title, n.message, n.audience, n.target, n.devices, n.sent, n.status, n.priority, n.created_at, n.completed_at,
      coalesce(n.sent_by, a.display_name) as sent_by
      from nexora_admin.notifications n left join nexora_admin.accounts a on a.id = n.created_by order by n.created_at desc limit 200 $q$));
end $$;

-- Announcements: remember that a phone notification was asked for, and send
-- it now (live) or when the publish time comes (scheduled).
create or replace function nexora_admin.announcement_push(p_ctx jsonb, p_body jsonb, p_result jsonb)
returns jsonb language plpgsql as $$
declare
  v_id bigint := (p_result ->> 'id')::bigint;
  v public.announcements;
  v_notification bigint;
begin
  select * into v from public.announcements where id = v_id;
  if not nexora_admin.j_bool(p_body, 'push') or not v.published then
    update public.announcements set push_requested = false where id = v_id and pushed_at is null;
    return p_result - 'push';
  end if;
  if v.pushed_at is not null then return p_result - 'push'; end if;
  if v.publish_at > now() then
    update public.announcements set push_requested = true where id = v_id;
    return (p_result - 'push') || jsonb_build_object('push_scheduled', true);
  end if;
  update public.announcements set push_requested = true, pushed_at = now() where id = v_id;
  v_notification := nexora_admin.log_notification(p_ctx, v.title, v.body, v.audience,
    case when v.student_codes is not null then 'STUDENTS:' || cardinality(v.student_codes) when v.class_names is not null then 'CLASSES:' || array_to_string(v.class_names, ', ') else 'ALL' end, v.id);
  return (p_result - 'push') || jsonb_build_object('push', nexora_admin.push_plan('📣 ' || v.title, v.body, v.audience, v.class_names, v.student_codes, v_notification, v.id));
end $$;

-- Due scheduled announcements, claimed once (several servers never send twice).
create or replace function nexora_admin.claim_due_pushes()
returns jsonb language plpgsql as $$
declare
  v record;
  v_plans jsonb := '[]';
  v_notification bigint;
begin
  for v in select * from public.announcements
           where push_requested and pushed_at is null and published and publish_at <= now() and (expires_at is null or expires_at > now())
           order by publish_at limit 20 for update skip locked loop
    update public.announcements set pushed_at = now() where id = v.id;
    insert into nexora_admin.notifications (title, message, audience, target, status, announcement_id, sent_by)
    values (left(v.title, 80), left(v.body, 300), case when cardinality(v.audience) = 1 then v.audience[1] else 'all' end,
            case when v.student_codes is not null then 'STUDENTS:' || cardinality(v.student_codes) when v.class_names is not null then left('CLASSES:' || array_to_string(v.class_names, ', '), 160) else 'ALL' end,
            'pending', v.id, coalesce(v.created_by_name, 'Scheduled'))
    returning id into v_notification;
    v_plans := v_plans || nexora_admin.push_plan('📣 ' || v.title, v.body, v.audience, v.class_names, v.student_codes, v_notification, v.id);
  end loop;
  -- Scheduled announcements that expired before going out are not sent late.
  update public.announcements set pushed_at = now() where push_requested and pushed_at is null and expires_at is not null and expires_at <= now();
  return v_plans;
end $$;

revoke all on function nexora_admin.push_plan(text, text, text[], text[], text[], bigint, bigint) from public;
revoke all on all functions in schema nexora_admin from public;

commit;

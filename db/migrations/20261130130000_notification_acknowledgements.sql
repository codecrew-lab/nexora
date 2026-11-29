-- NEXORA: "Seen" acknowledgements on notifications.
--
-- A student (signed in) or a parent (through the server, by student code)
-- taps "Seen" on a notification. The teacher sees who has seen each one.
-- One row per notification, student and role; deleting the notification or
-- the student removes the rows.

begin;

create table if not exists public.nexora_notification_acks (
  notification_id bigint not null references public.nexora_notifications(id) on delete cascade,
  student_id bigint not null references public.students(id) on delete cascade,
  role text not null check (role in ('student', 'parent')),
  acknowledged_at timestamptz not null default now(),
  primary key (notification_id, student_id, role)
);

create index if not exists nexora_notification_acks_student_idx on public.nexora_notification_acks (student_id);

alter table public.nexora_notification_acks enable row level security;
revoke all on table public.nexora_notification_acks from public, anon, authenticated;
grant select, insert on table public.nexora_notification_acks to authenticated;

drop policy if exists "Teachers read acknowledgements" on public.nexora_notification_acks;
create policy "Teachers read acknowledgements"
  on public.nexora_notification_acks for select to authenticated
  using ((select public.is_auraway_teacher()));

drop policy if exists "Students read their own acknowledgements" on public.nexora_notification_acks;
create policy "Students read their own acknowledgements"
  on public.nexora_notification_acks for select to authenticated
  using (role = 'student' and student_id = (select public.current_student_id()));

-- A student can only acknowledge, as themselves, a notification they can read
-- (the select policy on nexora_notifications decides that).
drop policy if exists "Students acknowledge notifications sent to them" on public.nexora_notification_acks;
create policy "Students acknowledge notifications sent to them"
  on public.nexora_notification_acks for insert to authenticated
  with check (
    role = 'student'
    and student_id = (select public.current_student_id())
    and exists (select 1 from public.nexora_notifications n where n.id = notification_id and n.audience in ('both', 'students'))
  );

commit;

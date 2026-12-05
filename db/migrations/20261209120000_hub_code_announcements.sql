-- Principal Hub, code sign-in: announcements.
--
-- The hub signs in with the school's login code and access code (the shared
-- account that no role limits). That account may now read every announcement
-- (drafts, scheduled, withdrawn) and create, edit, withdraw and delete them
-- through the existing table endpoint; row-level security decides. Accounts
-- limited by a role, students and parents keep read-only access to what is
-- published for them (announcements_read is unchanged).
--
-- Uses only the original announcement columns, so it applies to a database
-- before or after the Principal Hub server migrations. Safe to run again.

create or replace function public.nexora_hub_code_account()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.is_auraway_teacher() and not exists (select 1 from public.nexora_teacher_scope());
$$;
revoke all on function public.nexora_hub_code_account() from public;
grant execute on function public.nexora_hub_code_account() to authenticated;

grant select, insert, update, delete on table public.announcements to authenticated;

drop policy if exists announcements_hub_read on public.announcements;
create policy announcements_hub_read on public.announcements for select to authenticated
  using (public.nexora_hub_code_account());

drop policy if exists announcements_hub_insert on public.announcements;
create policy announcements_hub_insert on public.announcements for insert to authenticated
  with check (public.nexora_hub_code_account());

drop policy if exists announcements_hub_update on public.announcements;
create policy announcements_hub_update on public.announcements for update to authenticated
  using (public.nexora_hub_code_account()) with check (public.nexora_hub_code_account());

drop policy if exists announcements_hub_delete on public.announcements;
create policy announcements_hub_delete on public.announcements for delete to authenticated
  using (public.nexora_hub_code_account());

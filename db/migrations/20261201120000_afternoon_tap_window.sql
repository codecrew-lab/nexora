-- NEXORA: teacher-editable afternoon tap window for Full Day / Half Day
--
-- A student who tapped in the morning and taps again between afternoon_from
-- and afternoon_to (IST, both minutes included) has a Full Day; otherwise a
-- Half Day. The teacher portal works this out from rfid_scan_events, so only
-- the two times are stored here.
--
-- Safety: additive and idempotent. Defaults match the times the portal used
-- before this setting existed (13:00-13:10). Teachers already read and update
-- attendance_settings, so no grants or policies change.

begin;

alter table public.attendance_settings
  add column if not exists afternoon_from time not null default '13:00',
  add column if not exists afternoon_to time not null default '13:10';

do $$
begin
  alter table public.attendance_settings
    add constraint attendance_settings_afternoon_order check (afternoon_to >= afternoon_from);
exception when duplicate_object then null;
end $$;

commit;

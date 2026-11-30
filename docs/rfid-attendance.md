# RFID attendance

How a card tap becomes an attendance record, and how to deploy and run it.

## Flow

```
Student taps card
   │
   ▼
ESP32 reader (hardware/nexora_rfid_reader)
   │  POST /api/rfid/attendance
   │  header x-pulse-device-secret, body { card_uid, device_id, scanned_at? }
   ▼
NEXORA server (server/src/app.js)
   │  checks the device secret, validates the UID
   │  select record_rfid_scan(card_uid, device_id, scanned_at)
   ▼
Postgres (db/migrations/20261127120000_rfid_attendance_v2.sql,
          db/migrations/20261130120000_two_stage_attendance.sql)
   │  one transaction:
   │   ├─ student_rfid_cards  → which student owns this card?
   │   ├─ attendance_settings → is this a morning or an afternoon tap?
   │   ├─ attendance_records  → morning: insert Present, pending
   │   │                        afternoon: upgrade the same row to full day
   │   ├─ rfid_scan_events    → log the tap (including unknown cards)
   │   └─ rfid_devices        → reader last seen
   ▼
Reply { result, outcome, stage, student_name, status, day_status,
        display_status, afternoon_window, late } → OLED + buzzer

Every minute, whether or not anyone has a portal open:
NEXORA server (server/src/attendance.js) → select finalize_attendance()
   ├─ pending days whose afternoon window has closed → half day
   └─ at the absent cut-off: students with no record today → Absent
```

## Two-stage day (Full Day / Half Day)

| Student activity (default times, IST) | Final status |
| --- | --- |
| Morning tap only | Half Day Present |
| Morning tap + afternoon tap at 13:00, 13:05 or 13:10 | Full Day Present |
| Morning tap + afternoon tap at 13:11 or later | Half Day Present |
| No morning tap | Absent |

- **Morning tap** (07:00–12:30): records the arrival time and marks the day
  **Half Day Present – Pending**.
- **Afternoon tap** (13:00–13:10, both minutes included, so 13:10:59 still
  counts): upgrades the *same* record to **Full Day Present** and stores the
  afternoon tap time. It never creates a second record.
- **After 13:10**: a pending day becomes **Half Day Present**, either when the
  student taps late or when the server's finalizer runs (within a minute).
- **Absent at 13:15** on school days (Mon–Fri by default): every student with no
  record for the day gets an Absent row (`source = 'auto'`), and their parents
  get the usual absence notification. Skipped on calendar holidays; runs on a
  calendar *working day*. It runs once a day, so deleting an automatic Absent
  sticks.
- A tap with no morning record in the afternoon, or outside every window
  (before 07:00, during lunch), is logged but records nothing.

Every time is a setting (teacher portal → **Day status** → *Attendance times*).
Turning two-stage off brings back the old behaviour: one tap at any time marks
the whole day present, and nobody is marked absent automatically.

`status` keeps its values (Present / Absent / Leave), so percentages, charts,
report cards and notifications are unchanged; Full Day and Half Day both count
as present. The day is in `day_status` (`pending` / `half_day` / `full_day`).
Records from before the change have no day status and show as **Present**.

Teachers, students and parents then read the same `attendance_records` rows:

| Portal | Where | What they see |
| --- | --- | --- |
| Teacher | `teacher.html` → **Add User & Map RFID Card** (`teacher-enroll.js`) | New student, login and card in one step |
| Teacher | `teacher.html` → **RFID Attendance** (`teacher-rfid.js`) | Live taps, reader status, unknown cards to assign, card registry, late cut-off |
| Teacher | `teacher.html` → **Day status** (`teacher-day-attendance.js`) | Live counts (Full Day, Half Day, Pending, Absent) and each student's morning and afternoon tap, refreshed every 15 s; the attendance time settings |
| Teacher | `teacher.html` → **Attendance** (Class Attendance Manager) | Register per class/date. RFID taps are pre-filled; teacher sets Full Day / Half Day / Absent / Leave |
| Teacher | `teacher.html` → **Attendance reports** (`teacher-day-attendance.js`) | Daily records by date range, class and status, with CSV export |
| Student | `attendance.html` | Own history: Full Day / Half Day, tap times, On time / Late |
| Parent | `parent.html` via the server's `parent-report` function | Child's history: Full Day / Half Day, tap times, On time / Late |

Display rules (RFID vs. manual, late, Full Day / Half Day labels) live in one
place: `attendance-utils.js`.

## Data model

| Table | Purpose | Who can read / write from the browser |
| --- | --- | --- |
| `attendance_records` | One row per student per day. Adds `source` (`manual`/`rfid`/`auto`), `scanned_at` (morning tap), `device_id`, `is_late`, `day_status`, `afternoon_scanned_at`, `afternoon_device_id`, `finalized_at` | Teachers manage; students read their own |
| `student_rfid_cards` | Card UID → student. One active card per student; a UID is unique | Teachers |
| `rfid_scan_events` | Every tap, its `stage` (morning/afternoon) and its result | Teachers read and delete; only the server inserts |
| `rfid_devices` | Reader heartbeat: last seen, firmware, Wi-Fi signal, queued taps | Teachers read and delete; only the server writes |
| `attendance_settings` | Late cut-off (09:30), morning window (07:00–12:30), afternoon window (13:00–13:10), absent time (13:15), school days (Mon–Fri), two-stage on/off. All IST | Teachers |

`record_rfid_scan()`, `record_rfid_scan_at()`, `finalize_attendance()` and
`rfid_device_heartbeat()` are not executable by the `anon` and `authenticated`
roles that browser requests run as. Only the server calls them, so browsers
cannot fake taps or finalize a day.

### Rules

- The attendance **date**, and whether a tap is a morning or an afternoon tap,
  come from the tap time in IST. Online taps use the server's clock.
- The **first** morning tap inserts Present (pending). Repeat taps return
  `already_marked`; the row's unique key (student, date) makes duplicates
  impossible, even from two readers at once.
- **A teacher's decision wins.** Absent, Leave, or a Full Day / Half Day set in
  the register is never changed by a tap. Only the finalizer's automatic Absent
  gives way, to a real morning tap that synced late.
- A tap is **late** when its IST minute is after `attendance_settings.late_after`.
  Changing a time affects new taps only; finalised days are not recalculated.
- **Offline taps** carry their original time and are judged by it: an afternoon
  tap at 13:05 that reaches the server at 14:30 still makes a full day, even if
  the finalizer had already closed the day as half day. A morning tap that syncs
  after the deadline is recorded as half day. With two readers, an afternoon tap
  that arrives before its morning tap is remembered and applied when the morning
  tap arrives. Future times are clamped to now; taps older than 7 days are
  rejected (`scan_too_old`).
- **Reader replies** keep `result` within what 2.0 firmware understands
  (`present_marked`, `already_marked`, … and `not_recorded`). `outcome` carries the
  exact result (`present_marked`, `full_day_marked`, `afternoon_late`,
  `no_morning_tap`, `outside_window`, …) for 2.1 firmware.

## Deploy

1. **Database**: `cd server && npm run db:setup` creates everything, including
   the RFID tables and functions ([postgres.md](postgres.md)).
2. **Device secret**: set `PULSE_RFID_DEVICE_SECRET` in the server's environment
   to at least 32 random characters (`openssl rand -hex 24`) and restart the
   server. Use the same value in each reader's `config.h`.
3. **Readers**: set `ATTENDANCE_ENDPOINT` in `config.h` to
   `https://<your server>/api/rfid/attendance` and flash
   `hardware/nexora_rfid_reader` (see its README).
4. **Web**: merge to `main`. GitHub Pages publishes the portals. Until the
   migration has run, the RFID panel shows a setup hint.

**Upgrading to two-stage attendance** (in this order):

1. `cd server && npm run db:migrate` applies
   `20261130120000_two_stage_attendance.sql`. Safe on a live database: it only
   adds columns and functions, and moves today's RFID rows to pending.
2. Deploy the server ([postgres.md](postgres.md#publish-it)). It starts the
   finalizer; the parent report starts sending day statuses.
3. Merge the web changes. Until steps 1–2 are done, *Day status* shows a setup
   hint and the register keeps its old Present / Absent / Leave choices.
4. Re-flash readers with firmware 2.1.0 for the new screens (optional; 2.0.0
   readers keep working).
5. Check the times under **Day status → Attendance times**, especially the
   school days, before the first absent cut-off.

## Daily use

- **New student with a card**: tap the new card on a reader, then in the teacher
  portal under *Add User & Map RFID Card* enter the name, class and a password,
  pick the card from *Recently tapped* and press **Add user**. The student, their
  login and the card are saved together.
- **Card for an existing student**: press **Map card** (or **Change card**) on
  the student's row, or tap the card and choose the student under *Unknown cards*.
- **Lost card**: **Deactivate** it under *Registered cards*, then assign the new one.
  Assigning a new card to a student with an active card replaces the old one.
- **During the day**: open **Day status**. Counts and the student list update
  every 15 seconds. After 13:10 pending students turn Half Day; at 13:15 the rest
  turn Absent without anyone pressing anything.
- **Corrections**: open *Attendance*, load the class and date, set Full Day,
  Half Day, Absent or Leave and save. Only changed rows are saved, so tap times
  are kept. A student who forgot their card in the afternoon can be set to Full
  Day here.
- **Reports**: **Attendance reports** → choose dates, class and status → **Show**,
  then **Export CSV** (opens in Excel or Google Sheets).
- **Holiday**: add it to the academic calendar as a *holiday* so nobody is marked
  absent, or untick the day under *School days*.
- **Reader offline?** *Readers* shows the last heartbeat. Offline readers keep
  taps and sync them when they reconnect (`Q` count on the OLED).

## Housekeeping

`rfid_scan_events` grows by one row per tap. To keep 6 months:

```sql
delete from public.rfid_scan_events where received_at < now() - interval '180 days';
```

## Limitations

RFID UIDs can be cloned and a stolen reader holds the device secret. Treat a tap
as a convenience, not proof of identity: keep readers supervised and correct
records in the portal. If a reader is lost, rotate `PULSE_RFID_DEVICE_SECRET` and
re-flash the remaining readers.

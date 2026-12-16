# Principal Hub

`principal.html` is the principal's command centre for the whole school. It is
reachable from the portal chooser (`portals.html` → **Principal Hub**) and from
the installed app's shortcuts.

```
principal.html + principal-hub.js + principal-hub-views.js + principal.css
        │  POST /api/principal/<action>   (Authorization: Bearer <hub session token>)
        ▼
NEXORA server (server/src/app.js)  rate limits · bcrypt hashing · credential generation · push notifications
        │  select public.nexora_admin_api(action, token, body)   (server privileges only)
        ▼
PostgreSQL: nexora_admin.a_<action>(ctx, body)   session check · validation · one transaction · audit trail
```

Everything lives in the existing NEXORA server and PostgreSQL database. There
is no second database and no new provider.

## Setting it up (once, on the server)

1. Apply the migrations: `cd server && npm run db:migrate`
   (adds `20261206120000_principal_hub_schema.sql`,
   `20261206120100_principal_hub_actions.sql`,
   `20261206120200_principal_notifications.sql`).
2. Create the principal's codes:
   ```sh
   cd server
   npm run principal:setup -- --name="Dr. Meena Rao"
   ```
   It prints the **school code** (level 1), the **principal login code**
   (level 2) and the **principal secret code** (level 3) **once**. They are
   stored only as salted, iterated hashes. Write them down.
3. Deploy the server (see [postgres.md](postgres.md#publish-it)) and merge the
   web files to `main` so GitHub Pages publishes `principal.html`.

Recovery, with database access on the server:

| Command | Effect |
| --- | --- |
| `npm run principal:setup -- --reset-principal` | New login and secret codes; unlocks the account and ends its sessions |
| `npm run principal:setup -- --reset-school-code` | New school code |
| `npm run principal:setup -- --reset-principal --reset-school-code` | All three codes lost: sets them again from `PRINCIPAL_SCHOOL_CODE`, `PRINCIPAL_LOGIN_CODE` and `PRINCIPAL_SECRET_CODE` in `.env` (or generates new ones). Works before and after the server update |

No new environment variables are needed.

## Signing in and sessions

- The hub opens only with the principal's own three codes, one per screen:
  school code (level 1), principal login code (level 2) and principal secret
  code (level 3). They are separate from the login code and access code of the
  Teacher portal, which do not open the hub. They are checked in the school's
  database on the same server, before and after the server update.
  Nothing is sent until the last step; the server then checks them together and
  answers every mistake with the same message, so it never reveals which code
  was wrong (the security log records which one, for the principal).
- Limits: 5 failed sign-ins per address per 15 minutes (server), a lock after
  5 failures on the account (database, 30 minutes), and a global flood guard.
- The session token is random, stored hashed in `nexora_admin.sessions`, and
  kept by the browser in `sessionStorage` only (gone when the tab closes).
  Codes are never stored in the browser.
- Sessions end after 30 idle minutes or 8 hours (Settings → Security), and on
  sign-out. Sensitive actions (deleting, resetting teacher codes, closing a
  portal, removing attendance) ask for the secret code again.
- Browser roles cannot call `nexora_admin_api` at all; only the server can.

## Teachers

- The principal adds a teacher with a **Teacher Code** (staff ID), a **Login
  Code** and an **Access Code**, generated or typed in. Codes are checked for
  uniqueness, and a teacher with the same name is flagged as a possible
  duplicate.
- Teachers sign in to the Teacher portal with **Login Code + Access Code**,
  as before. The shared codes from the server environment keep working.
- The principal can always see each teacher's login code and access code
  (Teachers list → *Show access codes*, or the teacher's profile), and copy or
  print them. The access code is also stored as a bcrypt hash, which is what
  sign-in checks.
- Status: **active**, **inactive** or **suspended** (with a reason). Anything
  but active blocks sign-in and ends the teacher's sessions immediately; open
  pages stop working at once, because the server now checks that a token's
  session still exists.
- Resetting codes issues a new access code (and optionally a new login code)
  and signs the teacher out everywhere.
- Profile: assigned students (from their classes), timetable, sign-in history,
  activity (attendance marked, homework set, marks entered) and the full change
  history. NEXORA does not record teacher attendance at school; "days signed
  in" counts days the teacher used the portal.

## Students and parents

- Add, edit, import (CSV), move classes in bulk, **archive** (login and RFID
  cards switched off, hidden from the portals, records kept) and restore, or
  delete permanently (typed confirmation). Generated passwords are shown once;
  student passwords are stored only as bcrypt hashes.
- Assign, replace (lost card) and deactivate RFID cards.
- Parent records link several children. Parent portal access can be **paused**
  per child or per parent (with a reason). Parents can send requests from the
  Parent portal (*Contact the school*); the principal replies in the hub and
  the reply appears in the Parent portal.

## Attendance and RFID

- Daily register with filters, a live monitor (refreshes every 5 seconds),
  trends, the absentee watchlist and reader status.
- Corrections need a reason. The record keeps its original RFID tap time,
  reader and source; the change, the reason, the principal's name and the time
  go to `nexora_admin.attendance_corrections`, which cannot be edited or
  deleted. RFID scan history is never changed.
- The reader workflow (`/api/rfid/attendance`, `record_rfid_scan`) is unchanged.

## Academics, examinations, timetable

- Performance by subject, class and exam, distribution, students needing
  support, marks (corrections need a reason), assignment completion, classes and
  divisions, subjects and academic years.
- Examinations create `nexora_exams` rows (the students' exam page shows them)
  for chosen classes. Duplicate exams and timetable clashes for a class are
  refused; marks above the maximum are refused. Results stay hidden from
  students and parents (and are not pushed) until the principal publishes them.
  Exams created by teachers behave as before.
- Timetable periods can have a class, a teacher and a subject. Teacher and class
  conflicts are refused; drafts stay hidden until published. Students see the
  whole-school periods plus their class's; parents the same.

## Announcements and notifications

- Announcements: draft, publish, schedule, pin, expire, withdraw; for students,
  parents and/or teachers; whole school, chosen classes or chosen students.
- **Notifications** section: instant phone notifications (normal or urgent)
  with a matching notice in the portals, delivery history (devices, delivered,
  failed), and devices registered per role.
- Scheduled announcements send their phone notification when they go live
  (the server checks every 30 seconds, and sends each one once).
- Automatic notifications (homework, attendance, marks, announcements) can be
  switched on or off in Settings → Notifications.
- Push uses the existing web-push setup (`VAPID_*`); without it, messages appear
  in the portals only and the hub says so.

## Reports

Daily, weekly, monthly and annual attendance, attendance by student and class,
the full register, corrections, class and student performance, exam results,
teacher activity, RFID device activity, parent portal activity, school activity
history, and student/teacher/parent lists. Each downloads as **CSV** or opens as
a printable A4 document; choose *Save as PDF* in the print dialog.

## Settings

School information, portal availability (students, teachers, parents), what
parents can see, attendance (late time, leaderboard), notification switches,
session and lockout limits, the principal's own codes, the school code, and
signing all students or teachers out.

## Audit trail

`nexora_admin.audit_log` records every change: action, who, when, the affected
record and the details (before and after where relevant). A trigger refuses
updates and deletes, so entries cannot be changed through the application.
Sign-in and security events are listed alongside.

## Tests

`cd tests && npm run test:principal` runs `principal-hub.test.mjs` (every
action, permissions, sign-in, sessions, audit, notifications) and
`principal-ui.test.mjs` (the real page in jsdom against the real server).

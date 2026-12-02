# Admin Hub

The Admin Hub (`admin.html`) is the school office's control panel inside the
NEXORA website. It manages students, teachers, parent records, attendance and
RFID cards, announcements and files, notifications, reports, administrators
and school settings. It is linked from the portal chooser (`portals.html`) as
"School administration".

Everything sensitive happens on the NEXORA server (`server/src/admin.js`,
`server/src/admin-actions.js`). The page only drives the screens; nothing in
the browser decides who may do what.

## First-time setup

1. Apply the database migration (adds the `nexora_admin` schema):

   ```sh
   cd server
   npm run db:migrate
   ```

2. Create the school code and the primary administrator, on the server:

   ```sh
   npm run admin:setup -- --name="Principal's name"
   ```

   The command prints three codes **once**: the school code (level 1), the
   admin login code (level 2) and the secret code (level 3). Write them down
   and hand them over in person. They are stored only as bcrypt hashes and
   cannot be shown again, only replaced.

   To choose the school code yourself: `npm run admin:setup -- --school-code=YOUR-CODE`
   (8–60 letters, digits or hyphens).

3. Open `admin.html`, enter the three codes, and fill in **Settings → School
   information**.

If the API is not at `https://nexora-api.azurewebsites.net`, also update the
`connect-src` list in the Content-Security-Policy at the top of `admin.html`,
or the page cannot reach it.

### Recovery

| Problem | On the server |
| --- | --- |
| Primary administrator lost their codes or is locked out | `npm run admin:setup -- --reset-primary` (new codes, unlocks, ends their sessions) |
| School code leaked | `npm run admin:setup -- --reset-school-code` (or **Settings → School access code**) |
| Another administrator is locked out | The primary administrator: **Administrators → Unlock** or **New codes** |

## Sign-in and sessions

| Step | Checked on the server |
| --- | --- |
| 1. School code | Against the bcrypt hash in `nexora_admin.settings`. A correct code starts a five-minute *challenge* (a random token, stored hashed). |
| 2. Admin login code | Against each active administrator's bcrypt hash. The challenge allows three wrong answers, then it ends and sign-in starts again. |
| 3. Secret code | Against that administrator's bcrypt hash. Repeated wrong codes lock the account (default: 5 wrong codes, 30 minutes). |

- Every address is limited to 15 wrong answers per 15 minutes across all three
  steps. Behind a proxy, set `TRUST_PROXY=1` so the limit sees real addresses.
- The session token is random, stored hashed, and works only for
  `/api/admin/*`. It is not a portal token: the student/teacher data API refuses it.
- Sessions end after 30 minutes without activity or 8 hours in total
  (**Settings → Admin Hub security**). The page keeps the token in
  `sessionStorage`, so closing the tab also ends it on that device.
- **Step-up:** deleting students, teachers, parents or attendance records,
  resetting codes, managing administrators, changing security settings, renaming
  classes and downloading a backup all need the secret code entered again
  within the last 5 minutes. The page asks for it when needed.
- Every sign-in, failure, lockout, confirmation and sign-out is recorded in
  `nexora_admin.security_events` (**Security & activity → Security events**).
  Every change is recorded in `nexora_admin.audit_log` with the
  administrator's name (**Security & activity → Activity log**).

## Administrators and permissions

The primary administrator (created by `admin:setup`) has every permission and
cannot be changed, deactivated or removed from the Hub. Only the primary
administrator adds, edits, deactivates or removes other administrators. Each
other administrator gets any of these sections:

`students`, `teachers`, `parents`, `attendance`, `content`, `notifications`,
`reports`, `settings`, `security` (administrator list, logs and sessions).

Changing someone's permissions or deactivating them takes effect on their very
next request.

## What each section does

| Section | Notes |
| --- | --- |
| Students | Add, edit, delete (with everything recorded for the student), CSV import/export, set portal passwords, assign RFID cards, guardian details, attendance history. The student ID is the login name and the parents' code, so it never changes. |
| Teachers | Individual teacher accounts with their own login code and access code (shown once). They sign in at the normal teacher portal. Activate/deactivate, new access code, classes and subjects, activity counts. The shared codes in `.env` keep working until you remove them. |
| Parents | Contact records and which children each parent is linked to, plus when the parent portal was opened with a linked child's code. Parents still sign in with the student code; there are no parent passwords. |
| Attendance & RFID | Overview by day and class, a day register where every change needs a reason (kept with the previous value in the audit log), readers' status, unregistered cards (assign in one step), the card registry and students with more than one active card. The ESP32 readers and `/api/rfid/attendance` are unchanged. |
| Announcements & resources | Announcements, notes, links and files (PDF, images, Office, text, ZIP; up to 5 MB, stored in PostgreSQL) for students, teachers and/or parents, optionally one class, with scheduling and pinning. They appear on the student dashboard, the teacher overview and in the parent portal. |
| Notifications | Push notifications to everyone, students, parents (whole school, one class or one student) or teachers, with a history and delivery count. Needs the existing VAPID keys; no new service. Teachers turn notifications on under **Notifications** in the teacher portal. |
| Reports | Students, teachers, parent records, attendance records, class-wise attendance, monthly summary and administrative activity, with charts and CSV download. |
| Settings | School information, academic year, classes and divisions (renaming moves students, homework targets and content), parent portal switches (turn off code access, or hide attendance, homework, timetable or teacher notes), the late-arrival time, session and lockout limits, the school code, and a JSON backup (no passwords, codes or files). |

## Limits worth knowing

- **Parent "accounts" are records, not logins.** Anyone with a student's code
  can open the parent portal for that student, as before. *Parent portal
  activity* therefore shows use of the code, not of a particular person. To
  give parents their own sign-in, the parent portal and server need a
  parent-account login (a separate piece of work).
- **Rate limits are kept in memory** by the server process. If the server is
  ever run as several instances, add a rate limit at the proxy as well.
- **Files live in the database.** Fine for circulars and notes; for large media
  a storage service would be better.
- **The page cannot send `frame-ancestors`.** GitHub Pages does not allow
  custom headers. If you host the site yourself, add
  `Content-Security-Policy: frame-ancestors 'none'` to stop other sites framing it.

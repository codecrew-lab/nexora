# Admin Hub

The Admin Hub (`admin.html`) is the school office's control panel inside the
NEXORA website, for the principal only. It manages students, teachers, parent
records, attendance and RFID cards, announcements and files, notices, reports,
a data explorer and school settings. It is linked
from the portal chooser (`portals.html`) as "School administration".

## Where the backend lives

The Admin Hub's backend is **inside the database**, so it works through the
existing NEXORA server without redeploying it:

```
admin.html ──POST /api/rpc/nexora_admin_api──► NEXORA server (unchanged) ──► PostgreSQL
                                                                              public.nexora_admin_api()
                                                                              nexora_admin.* (private schema)
```

- `db/migrations/20261203120000_admin_db_backend.sql`: code hashing, the
  three-step sign-in, sessions, administrator roles, teacher roles and the
  row-level-security policies that enforce them.
- `db/migrations/20261203120100_admin_db_actions.sql`: every Admin Hub action
  and the entry point `public.nexora_admin_api(p_action, p_token, p_body)`,
  plus `nexora_school_content`, `nexora_resource_file` and
  `nexora_my_teacher_access` for the portals.

All of it is `SECURITY DEFINER` code that owns the tables. Browser roles have
no access to the `nexora_admin` schema; they can only call the entry functions,
which check everything themselves.

## First-time setup

With database access (`DATABASE_URL` in `.env`):

```sh
cd server
npm run db:migrate
npm run admin:setup -- --name="Principal's name"
```

`admin:setup` prints three codes **once**: the school code (level 1), the admin
login code (level 2) and the secret code (level 3). Write them down and hand
them over in person. They are stored only as salted hashes.

If you set up the earlier, server-side Admin Hub, run
`npm run admin:setup -- --reset-primary --reset-school-code` once: its codes
used a different hash.

### Recovery

| Problem | With database access |
| --- | --- |
| Primary administrator lost their codes or is locked out | `npm run admin:setup -- --reset-primary` |
| School code leaked | `npm run admin:setup -- --reset-school-code` (or **Settings → School access code**) |

## Sign-in and sessions

| Step | Checked in the database |
| --- | --- |
| 1. School code | Against its hash in `nexora_admin.settings`. A correct code starts a five-minute *challenge* (random token, stored hashed). |
| 2. Admin login code | Looked up by a salted hash. The challenge allows three wrong answers. |
| 3. Secret code | Against the administrator's hash. Repeated wrong codes lock the account (default 5 wrong codes, 30 minutes). |

- Codes are hashed with 20,000 rounds of salted SHA-256 (`nexora_admin.hash_code`).
  The `pgcrypto` extension (bcrypt) is not enabled on the hosted database; to
  use it, an Azure administrator adds `PGCRYPTO` to the server parameter
  `azure.extensions`. All generated codes are long and random, so iterated
  SHA-256 is strong for them.
- The database cannot see callers' addresses, so instead of a per-address
  limit, sign-in pauses for everyone when there are 30 wrong answers in a minute.
- The session token is random, stored hashed, and only works as the
  `p_token` argument of `nexora_admin_api`. It is not a portal token.
- Sessions end after 30 minutes without activity or 8 hours in total
  (**Settings → Admin Hub security**). The page keeps the token in
  `sessionStorage` (this tab only).
- **Step-up:** deleting records, resetting codes, managing administrators,
  changing security settings, renaming classes and downloading a backup need
  the secret code again within the last 5 minutes.
- Every sign-in, failure, lockout and confirmation is in
  `nexora_admin.security_events`; every change is in `nexora_admin.audit_log`.

## Principal only

The Admin Hub has one account: the principal, created by `admin:setup`. There
are no other administrators and no roles. Every teacher with an individual
account has full access in the teacher portal, like the shared teacher login.
The principal can create new codes for themselves under **Security & activity →
New codes for me**.

The database still contains the role tables and policies from the first
version; with no roles assigned they do not limit anyone.

## Teachers' sign-in

An individual teacher's login code and access code are created in the Admin
Hub and shown once. The access code is bcrypt-hashed in the administrator's
browser (`vendor/bcrypt.js`) and stored as the password of the teacher's
account `<login code>@teachers.nexora.local`. The teacher portal first tries
the shared codes, then signs in with that account through the server's normal
password sign-in. Student portal passwords set in the Admin Hub work the same way.

## What each section does

| Section | Notes |
| --- | --- |
| Dashboard | Totals, today's attendance, the week, things that need attention, recent activity, RFID taps, announcements. |
| Students | Add, edit, delete, CSV import/export, portal passwords, RFID cards, guardian details, attendance history. |
| Teachers | Individual accounts with codes, classes and subjects, activate/deactivate, new access code, activity counts. |
| Parents | Contact records linked to children, and when the parent portal was opened for them. Parents still sign in with the student code. |
| Attendance & RFID | Overview by day and class, a day register where every change needs a reason (kept with the previous value), readers, unregistered cards, card registry, students with several cards. |
| Announcements & resources | Announcements, notes, links and files (up to 700 KB each) for students, teachers and/or parents, optionally one class, scheduled and pinned. They appear on the student dashboard, the teacher overview and the parent portal. |
| Notices | A pinned notice for everyone, students, parents or teachers (whole school or one class) for 7 days. |
| Reports | Students, teachers, parent records, attendance, class-wise, monthly, admin activity; charts and CSV. |
| Data explorer | Browse every record type (students, attendance, RFID taps, marks, homework, completion, exams, timetable, teachers, parents, announcements, admin activity) with search, class and date filters, paging and CSV export. |
| Settings | School details, academic year, classes (renaming moves students and content), parent portal switches, late-arrival time, session and lockout limits, school code, JSON backup. |

## Limits of the database backend

- **Files up to 700 KB**: the server accepts requests of about 1 MB, and a
  file grows by a third as text.
- **Notices, not phone pushes**: push alerts for homework, attendance and marks
  work as before, but the Hub's own messages are in-portal notices.
- **Parent switches are applied by the parent portal page.** The server's
  older parent report still answers anyone with a valid student code; the
  switches stop the page showing it.
- **Parents** have no passwords; *portal activity* shows use of a child's code.
- If the server is later updated, nothing here changes: the Admin Hub keeps
  using the database functions.

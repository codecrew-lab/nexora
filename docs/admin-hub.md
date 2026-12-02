# Admin Hub

The Admin Hub (`admin.html`) is the principal's control panel inside the
NEXORA website. The principal can see every student and edit their details,
follow attendance and RFID entries, see parent requests, publish announcements,
files and notices, and use reports, the data explorer and settings. It is
linked from the portal chooser (`portals.html`) as "Principal".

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
- **Step-up:** deleting records, resetting codes, changing security settings, renaming classes and downloading a backup need
  the secret code again within the last 5 minutes.
- Every sign-in, failure, lockout and confirmation is in
  `nexora_admin.security_events`; every change is in `nexora_admin.audit_log`.

## Principal only

The Admin Hub has one account: the principal, created by `admin:setup`. There
are no other administrators and no roles. It installs as its own app,
**NEXORA Admin** (`admin.webmanifest`, Install admin app in the sidebar).

### Teachers

The principal adds teachers with a login code and a password (typed or
generated). The teacher signs in at the teacher portal with them; the shared
teacher codes keep working too. The principal can see each teacher's login
code and password again with **Show login** (every view is in the activity log).
To make that possible the password is also stored readable in the private
`nexora_admin` schema, which browser roles cannot reach; it is never in backups
or reports. The sign-in itself uses only the bcrypt hash.

A teacher adds students in the teacher portal (`nexora_teacher_add_student`):
those students, their attendance, marks, cards and homework status are visible
only to that teacher and the principal. The shared teacher login sees the
school's own students (those no individual teacher added). Row-level security
in the database enforces this (`public.nexora_teacher_sees`).

### Announcements

- **Announcements & resources** reach the teacher and/or parent portals, for every
  class or the ticked classes (a class announcement reaches teachers who have that
  class on their record).
- **Assignments → Open → Send announcement to students** reaches students only:
  everyone in the ticked classes, or only those who have not submitted.
- The portals show them under **From the Principal**. In the teacher portal a
  teacher can turn on notifications: while the teacher portal is open (or the
  installed app is running) new announcements pop up as notifications. The
  live server cannot push to teachers' phones when the app is closed.

## What each section does

| Section | Notes |
| --- | --- |
| Dashboard | Totals, today's attendance, the week, things that need attention, recent activity, RFID taps, announcements. |
| Students | Every student (including those teachers added) with details and attendance history. Edit name, class, grade and division, set a portal password, assign an RFID card, CSV export. |
| Teachers | Add teachers with a login code and password, Show login, new password, classes and subjects, deactivate, remove. |
| Parents | Parent requests: each time the parent portal was opened with a student code. |
| RFID attendance | Students who tapped their card on a day (previous/next day or any date), by class, on time or late, with CSV. |
| Assignments | Every assignment with submitted / total; open one for each student's submission and send students an announcement. |
| Announcements & resources | For the teacher and parent portals, every class or chosen classes; files up to 700 KB. |
| Reports, Data explorer | Read-only reports and every record type with CSV. |
| Security & activity | Sign-in events, the activity log, portal sessions, and new codes for the principal. |
| Settings | School details, classes, parent portal switches, late-arrival time, session limits, school code, backup. |

## Limits of the database backend

- **Files up to 700 KB**: the server accepts requests of about 1 MB, and a
  file grows by a third as text.
- **Notices, not phone pushes**: push alerts for homework, attendance and marks
  work as before, but the Hub's own messages are in-portal notices.
- **Parent switches are applied by the parent portal page.** The server's
  older parent report still answers anyone with a valid student code; the
  switches stop the page showing it.
- **Parents** have no passwords; *parent requests* show use of a child's code.
- If the server is later updated, nothing here changes: the Admin Hub keeps
  using the database functions.

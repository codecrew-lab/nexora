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

## Principal and teachers

The Admin Hub has one account: the principal, created by `admin:setup`. There
are no other administrators and no roles. The principal can create new codes
for themselves under **Settings → Security & sign-ins → New codes for me**.

The principal adds **teachers** under **Teachers**, each with a login code and a
secret code. Both codes stay visible to the principal on that page (with
**Copy codes**), so they can be looked up again at any time. The secret code is
kept readable in `nexora_admin.teachers.access_code` (a private schema the
browser cannot read; it is not in the JSON backup) next to the bcrypt hash that
sign-in checks. **New secret code** replaces it and signs the teacher out.

A teacher's account is `<login code>@teachers.nexora.local` with the `teacher`
role, so they have full teacher-portal access, including adding students. The
teacher portal first tries these codes with the server's ordinary password
sign-in, then the shared `TEACHER_LOGIN_CODE` / `TEACHER_ACCESS_CODE`; this
works on the deployed server without an update. Codes are not case-sensitive.

## Layout

The sidebar has eight links. Related pages are tabs inside them.

| Link | Tabs / contents |
| --- | --- |
| Home | Today's numbers, things that need attention, quick actions (send a message, add a teacher, today's attendance and its PDF) |
| Students | Every student; **Open** shows attendance, marks by subject, assignments not completed and parent visits |
| Teachers | Add, edit, deactivate or remove teachers; their codes |
| Attendance | Overview · Day register (with **Download PDF**) · Absentee watchlist · RFID cards |
| Assignments | Completion by class, students behind, each assignment's "who is missing" list and a reminder |
| Messages | Send a message (whole school, one class or chosen students found by search) · Announcements & files |
| Reports | Reports · Parent visits · All data |
| Settings | School settings · Security & sign-ins |

## Messages and alerts

- A message to **chosen students** is stored as an announcement with
  `student_codes`; only those students, and their parents, see it. Class and
  whole-school messages work as before.
- The student, parent and teacher portals show a banner, a count in the tab
  title and the app badge when something new from the principal arrives, and a
  system notification if the user tapped **Turn on alerts**. The student and
  teacher portals check every two minutes while open. Phone pushes while the
  app is closed still need the server update (the deployed server only pushes
  assignments, attendance and marks to students and parents).

## Daily attendance PDF

`attendance-report.js` lays out one day's attendance (summary, per-class
tables, signature lines) and opens the print dialog, where **Save as PDF**
makes the file. The principal uses **Attendance → Day register → Download PDF**
(or the Home quick action); teachers use **Download PDF** on their Attendance
page (the chosen class, or all classes).

## Admin app

`admin.webmanifest` makes the Admin Hub installable as its own app,
"NEXORA Admin" (browser menu → Install / Add to Home screen on `admin.html`).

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

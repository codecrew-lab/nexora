// NEXORA Principal Hub: teacher sign-in mode (current server).
//
// When the NEXORA server has not been updated yet and no Admin Hub codes are
// available, the hub can sign in with the school's teacher codes and work on
// the teacher's permissions: the same table and function endpoints the
// Teacher portal uses (/api/db/query, /api/functions/*), so row-level security
// in the database decides what is allowed. Teacher accounts, parent records,
// announcements, the audit trail and school settings are outside a teacher's
// permissions; those sections are hidden and say so.
(function () {
  'use strict';

  const KEY = 'nexora-principal-staff';
  const ZONE = 'Asia/Kolkata';
  const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const fail = (message, code = 'invalid_input', status = 400) => Object.assign(new Error(message), { code, status });
  // The name shown in the hub: the account's own name, or "Principal" when it
  // has none or only a generic one.
  const hubName = name => (name && !/teacher/i.test(name) ? String(name) : 'Principal');
  const needsUpdate = what => fail(`${what} arrives with the NEXORA server update. It is not available on the current server yet.`, 'needs_update', 501);
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
  const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const hourOf = iso => Number(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', hour12: false }).format(new Date(iso))) % 24;
  const round1 = n => (n === null || n === undefined || Number.isNaN(n) ? null : Math.round(n * 10) / 10);
  const pct = (a, b) => (b ? round1((100 * a) / b) : null);
  const avg = list => (list.length ? list.reduce((s, x) => s + x, 0) / list.length : null);
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const randomCode = (groups, size) => {
    const bytes = new Uint8Array(groups * size);
    crypto.getRandomValues(bytes);
    return Array.from({ length: groups }, (_, g) => Array.from(bytes.slice(g * size, g * size + size), b => ALPHABET[b % 32]).join('')).join('-');
  };
  const text = (value, max, labelText, required = false) => {
    const v = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value === null || value === undefined ? '' : String(value);
    if (required && !v) throw fail(`${labelText} is required.`);
    if (v.length > max) throw fail(`${labelText} must be at most ${max} characters.`);
    return v || null;
  };
  const number = (value, labelText) => {
    const v = String(value ?? '').trim();
    if (!/^\d{1,4}(\.\d{1,2})?$/.test(v)) throw fail(`${labelText} must be a number with at most two decimals.`);
    return Number(v);
  };

  // --------------------------------------------------------------- session
  let base = '';
  const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { return null; } };
  const write = s => { try { s ? sessionStorage.setItem(KEY, JSON.stringify(s)) : sessionStorage.removeItem(KEY); } catch {} };

  async function post(path, body, token) {
    let response;
    try {
      response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body || {}) });
    } catch {
      throw fail('Could not reach the NEXORA server. Check the internet connection and try again.', 'network', 0);
    }
    let json = null;
    try { json = await response.json(); } catch {}
    if (!response.ok) {
      const e = json?.error;
      throw fail(typeof e === 'string' ? e : e?.message || `The request failed (${response.status}).`, (typeof e === 'object' && e?.code) || '', response.status);
    }
    return json;
  }
  async function refresh(s) {
    try {
      const next = await post('/api/auth/refresh', { refresh_token: s.refresh_token });
      write(next);
      return next;
    } catch (error) {
      if (error.status === 401) { write(null); throw fail('Your session has ended. Please sign in again.', 'admin_session_expired', 401); }
      throw error;
    }
  }
  async function authed(path, body) {
    let s = read();
    if (!s || !(s.session_expires_at > Date.now())) { write(null); throw fail('Please sign in again.', 'admin_session_required', 401); }
    if (s.expires_at * 1000 - Date.now() < 60000) s = await refresh(s);
    try {
      return await post(path, body, s.access_token);
    } catch (error) {
      if (error.status === 401 && error.code === 'token_expired') return post(path, body, (await refresh(s)).access_token);
      if (error.status === 401) { write(null); throw fail('Your session has ended. Please sign in again.', 'admin_session_expired', 401); }
      throw error;
    }
  }
  const query = async request => (await authed('/api/db/query', request)).data;
  const select = (table, columns, filters = [], order = [], limit) => query({ table, action: 'select', columns, filters, order, limit });
  const eq = (column, value) => ({ column, op: 'eq', value });
  const fn = (name, body) => authed('/api/functions/' + name, body);
  const userId = () => read()?.user?.id;
  const ANNOUNCEMENT_COLUMNS = 'id,title,body,audience,class_name,pinned,published,publish_at,expires_at,created_at,updated_at';
  const announcementState = a => (!a.published ? 'draft' : a.expires_at && new Date(a.expires_at) <= new Date() ? 'expired' : new Date(a.publish_at) > new Date() ? 'scheduled' : 'live');

  // ------------------------------------------------------------- data
  const STUDENT_COLUMNS = 'id,student_code,student_name,class_name,grade,division,guardian_name,guardian_phone,guardian_email,auth_user_id,created_at,study_hours,teacher_request,areas_to_improve';
  const allStudents = async () => (await select('students', STUDENT_COLUMNS, [], [{ column: 'class_name' }, { column: 'student_name' }])) || [];
  const recordsBetween = (from, to, extra = []) => select('attendance_records', 'id,student_code,attendance_date,status,is_late,source,scanned_at,device_id,created_at,marked_by',
    [{ column: 'attendance_date', op: 'gte', value: from }, { column: 'attendance_date', op: 'lte', value: to }, ...extra], [{ column: 'attendance_date', ascending: false }]);
  const activeCards = async () => (await select('student_rfid_cards', 'id,student_id,card_uid,active,created_at')) || [];
  const allMarks = () => select('student_marks', 'id,student_id,exam_name,subject,marks_obtained,marks_total,assessed_on,teacher_note,created_at',
    [], [{ column: 'assessed_on', ascending: false }]);
  const classesOf = students => [...new Set(students.map(s => s.class_name))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const devicesNow = async () => ((await select('rfid_devices', 'device_id,firmware_version,wifi_rssi,queued_scans,last_seen_at,last_scan_at,created_at').catch(() => [])) || [])
    .map(d => ({ ...d, online: Date.now() - new Date(d.last_seen_at).getTime() < 10 * 60000 }));
  const scansSince = (from, extra = []) => select('rfid_scan_events', 'id,card_uid,device_id,student_id,result,attendance_date,scanned_at,is_late',
    [{ column: 'attendance_date', op: 'gte', value: from }, ...extra], [{ column: 'id', ascending: false }], 2000).catch(() => []);
  const MAX_RE = /\n*Maximum marks: ([\d.]+)\s*$/;

  async function ensureClass(className) {
    const v = text(className, 60, 'Class', true);
    return v;
  }

  // Assign a card to a student, switching off their other cards. A card that
  // belongs to someone else is refused, never silently moved.
  async function assignCard(studentId, rawUid) {
    const uid = String(rawUid || '').replace(/[^a-fA-F0-9]/g, '').toUpperCase();
    if (!/^[0-9A-F]{8,20}$/.test(uid)) throw fail('A card UID is 8 to 20 hex characters, for example 39C38E02.');
    const [existing] = (await select('student_rfid_cards', 'id,student_id,active', [eq('card_uid', uid)])) || [];
    if (existing && existing.active && String(existing.student_id) !== String(studentId)) {
      const [owner] = (await select('students', 'student_name', [eq('id', existing.student_id)])) || [];
      throw fail(`Card ${uid} already belongs to ${owner?.student_name || 'another student'}. Deactivate it first.`, 'card_in_use', 409);
    }
    await query({ table: 'student_rfid_cards', action: 'update', values: { active: false }, filters: [eq('student_id', Number(studentId)), eq('active', true)] });
    if (existing) await query({ table: 'student_rfid_cards', action: 'update', values: { student_id: Number(studentId), active: true }, filters: [eq('id', existing.id)] });
    else await query({ table: 'student_rfid_cards', action: 'insert', values: { student_id: Number(studentId), card_uid: uid, created_by: userId() } });
  }

  // ------------------------------------------------------------ handlers
  const handlers = {
    async session() {
      const s = read();
      if (!s) throw fail('Please sign in again.', 'admin_session_required', 401);
      return { admin: { id: s.user.id, display_name: hubName(s.user.user_metadata?.display_name), is_primary: false }, school_name: '', idle_minutes: 30, expires_at: s.session_expires_at, staff: true };
    },
    async logout() { const s = read(); write(null); if (s?.refresh_token) await post('/api/auth/logout', { refresh_token: s.refresh_token }).catch(() => {}); return { ok: true }; },
    async 'step-up'() { return { ok: true }; },

    async lookups() {
      const [students, marks] = await Promise.all([allStudents(), select('student_marks', 'subject').catch(() => [])]);
      return { classes: classesOf(students), subjects: [...new Set((marks || []).map(m => m.subject))].sort(), teachers: [], years: [], school: {} };
    },

    async dashboard() {
      const day = today();
      const [students, recs, devices, scans, cards, marks, exams] = await Promise.all([
        allStudents(), recordsBetween(addDays(day, -55), day), devicesNow(), scansSince(day), activeCards(),
        select('student_marks', 'subject,marks_obtained,marks_total', [{ column: 'assessed_on', op: 'gte', value: addDays(day, -180) }]).catch(() => []),
        select('nexora_exams', 'id,title,subject,starts_at,status', [eq('status', 'published'), { column: 'starts_at', op: 'gte', value: new Date().toISOString() }], [{ column: 'starts_at' }], 50).catch(() => []),
      ]);
      const records = (recs || []).filter(r => r.attendance_date >= addDays(day, -55));
      const codes = new Set(students.map(s => s.student_code));
      const todays = records.filter(r => r.attendance_date === day && codes.has(r.student_code));
      const t = { date: day, students: students.length, present: 0, late: 0, absent: 0, leave: 0, rfid: 0 };
      todays.forEach(r => { if (r.status === 'Present') { t.present++; if (r.is_late) t.late++; } if (r.status === 'Absent') t.absent++; if (r.status === 'Leave') t.leave++; if (r.source === 'rfid') t.rfid++; });
      t.unmarked = Math.max(0, t.students - t.present - t.absent - t.leave);
      t.rate = pct(t.present, t.students);
      const week = Array.from({ length: 7 }, (_, i) => addDays(day, i - 6)).map(date => {
        const rs = records.filter(r => r.attendance_date === date);
        return { date, present: rs.filter(r => r.status === 'Present').length, late: rs.filter(r => r.status === 'Present' && r.is_late).length,
          absent: rs.filter(r => r.status === 'Absent').length, leave: rs.filter(r => r.status === 'Leave').length };
      });
      const weeks = Array.from({ length: 8 }, (_, i) => addDays(day, -7 * (7 - i) - ((new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7))).map(start => {
        const rs = records.filter(r => r.attendance_date >= start && r.attendance_date < addDays(start, 7));
        return { week: start, rate: rs.length ? pct(rs.filter(r => r.status === 'Present').length, rs.length) : null };
      });
      const hours = {};
      todays.filter(r => r.source === 'rfid' && r.scanned_at).forEach(r => { const h = hourOf(r.scanned_at); hours[h] ||= { hour: h, taps: 0, late: 0 }; hours[h].taps++; if (r.is_late) hours[h].late++; });
      const subjects = {};
      (marks || []).forEach(m => { (subjects[m.subject] ||= []).push((100 * m.marks_obtained) / m.marks_total); });
      const byName = Object.fromEntries(students.map(s => [s.id, s]));
      const withCard = new Set(cards.filter(c => c.active).map(c => String(c.student_id)));
      const absentees = Object.entries(records.filter(r => r.status === 'Absent' && r.attendance_date > addDays(day, -30)).reduce((a, r) => { a[r.student_code] = (a[r.student_code] || 0) + 1; return a; }, {})).filter(([, n]) => n >= 3).length;
      const offline = devices.filter(d => !d.online);
      const unknownToday = new Set(scans.filter(s => s.result === 'unregistered_card').map(s => s.card_uid)).size;
      const noCard = students.filter(s => !withCard.has(String(s.id))).length;
      const noLogin = students.filter(s => !s.auth_user_id).length;
      const alerts = [
        offline.length && { tone: 'bad', view: 'rfid', text: `${offline.length} RFID reader${offline.length > 1 ? 's are' : ' is'} offline: ${offline.map(d => d.device_id).join(', ')}` },
        unknownToday && { tone: 'warn', view: 'rfid', text: `${unknownToday} unregistered card${unknownToday > 1 ? 's were' : ' was'} tapped today.` },
        absentees && { tone: 'warn', view: 'attendance', text: `${absentees} student${absentees > 1 ? 's were' : ' was'} absent 3 or more times in the last 30 days.` },
        noLogin && { tone: 'muted', view: 'students', text: `${noLogin} student${noLogin > 1 ? 's have' : ' has'} no portal login yet.` },
        noCard && { tone: 'muted', view: 'rfid', text: `${noCard} student${noCard > 1 ? 's have' : ' has'} no active RFID card.` },
      ].filter(Boolean);
      return {
        counts: { students: students.length, archived_students: 0, teachers: null, teachers_active: null, teachers_suspended: 0, parents: null, classes: classesOf(students).length,
          upcoming_exams: (exams || []).filter(e => new Date(e.starts_at) < new Date(Date.now() + 30 * 86400000)).length, pending_requests: 0, live_announcements: null,
          devices: devices.length, devices_online: devices.filter(d => d.online).length },
        today: t, alerts, week, weeks, hourly: Object.values(hours).sort((a, b) => a.hour - b.hour),
        by_class: classesOf(students).map(c => {
          const inClass = new Set(students.filter(s => s.class_name === c).map(s => s.student_code));
          const rs = todays.filter(r => inClass.has(r.student_code));
          return { class_name: c, students: inClass.size, present: rs.filter(r => r.status === 'Present').length, late: rs.filter(r => r.status === 'Present' && r.is_late).length,
            absent: rs.filter(r => r.status === 'Absent').length, leave: rs.filter(r => r.status === 'Leave').length };
        }),
        subjects: Object.entries(subjects).sort().slice(0, 12).map(([subject, list]) => ({ subject, average: round1(avg(list)), marks: list.length })),
        exams: (exams || []).slice(0, 5).map(e => ({ ...e, class_names: [] })),
        activity: [],
        scans: scans.slice(0, 8).map(s => ({ ...s, student_name: byName[s.student_id]?.student_name, class_name: byName[s.student_id]?.class_name })),
        devices, announcements: [],
      };
    },

    // ----------------------------------------------------------- students
    async 'students-list'(body) {
      if (body.status === 'archived') return { students: [] };
      const day = today();
      const [students, cards, recs] = await Promise.all([allStudents(), activeCards(), recordsBetween(addDays(day, -29), day)]);
      const card = Object.fromEntries(cards.filter(c => c.active).map(c => [String(c.student_id), c.card_uid]));
      const att = {};
      (recs || []).forEach(r => { const a = (att[r.student_code] ||= { present: 0, marked: 0 }); a.marked++; if (r.status === 'Present') a.present++; });
      const s = (body.search || '').toLowerCase();
      return { students: students.filter(x => (!body.class_name || x.class_name === body.class_name)
        && (!s || [x.student_name, x.student_code, x.guardian_name].some(v => String(v || '').toLowerCase().includes(s))))
        .map(x => ({ ...x, has_login: Boolean(x.auth_user_id), card_uid: card[String(x.id)] || null, parents: 0, parent_access: true, present: att[x.student_code]?.present || 0, marked: att[x.student_code]?.marked || 0 })) };
    },
    async 'student-get'(body) {
      const [s] = (await select('students', STUDENT_COLUMNS, [eq('id', Number(body.id))])) || [];
      if (!s) throw fail('Student not found.', 'not_found', 404);
      const [cards, attendance, marks, assignments, updates] = await Promise.all([
        select('student_rfid_cards', 'id,card_uid,active,created_at', [eq('student_id', s.id)], [{ column: 'active', ascending: false }]),
        select('attendance_records', 'id,attendance_date,status,is_late,source,scanned_at,device_id', [eq('student_code', s.student_code)], [{ column: 'attendance_date', ascending: false }], 400),
        select('student_marks', 'id,assessed_on,exam_name,subject,marks_obtained,marks_total,teacher_note', [eq('student_id', s.id)], [{ column: 'assessed_on', ascending: false }]),
        select('assignments', 'id,title,subject,due_date,target_code', [{ column: 'target_code', op: 'in', value: ['ALL', s.student_code, 'CLASS:' + s.class_name] }], [{ column: 'due_date', ascending: false }], 60),
        select('student_updates', 'assignment_id,status,updated_at', [eq('student_code', s.student_code), { column: 'status', op: 'in', value: ['Completed', 'Not Completed'] }], [{ column: 'updated_at', ascending: false }]),
      ]);
      const latest = {};
      (updates || []).forEach(u => { latest[u.assignment_id] ||= u; });
      const sum = { days: attendance.length, present: 0, late: 0, absent: 0, leave: 0 };
      attendance.forEach(r => { if (r.status === 'Present') { sum.present++; if (r.is_late) sum.late++; } if (r.status === 'Absent') sum.absent++; if (r.status === 'Leave') sum.leave++; });
      return { student: { ...s, has_login: Boolean(s.auth_user_id) }, account: null, parent_access: true, cards, parents: [], attendance: attendance.slice(0, 180), summary: sum,
        marks: marks.map(m => ({ ...m, percent: pct(m.marks_obtained, m.marks_total) })),
        assignments: assignments.map(a => ({ ...a, status: latest[a.id]?.status || 'No response', updated_at: latest[a.id]?.updated_at })),
        parent_visits: { total: null, last_30_days: null }, corrections: [], history: [] };
    },
    async 'student-save'(body) {
      const values = { student_name: text(body.student_name, 120, 'Student name', true), class_name: await ensureClass(body.class_name), grade: text(body.grade, 20, 'Grade'),
        division: text(body.division, 20, 'Division'), guardian_name: text(body.guardian_name, 120, 'Guardian name'), guardian_phone: text(body.guardian_phone, 40, 'Guardian phone'),
        guardian_email: text(body.guardian_email, 200, 'Guardian e-mail') };
      if (body.id) {
        const [s] = await query({ table: 'students', action: 'update', values, filters: [eq('id', Number(body.id))], returning: 'id,student_code,student_name,class_name' });
        if (!s) throw fail('Student not found.', 'not_found', 404);
        return { ok: true, student: s };
      }
      // The teacher portal's own enrolment: student record, login and card together.
      const password = randomCode(3, 4);
      const r = await fn('student-enroll', { student_name: values.student_name, class_name: values.class_name, password, card_uid: body.card_uid || '' });
      const extra = Object.fromEntries(Object.entries(values).filter(([k, v]) => v && !['student_name', 'class_name'].includes(k)));
      if (Object.keys(extra).length) await query({ table: 'students', action: 'update', values: extra, filters: [eq('id', r.student.id)] });
      return { ok: true, student: r.student, credentials: { password } };
    },
    async 'student-password'(body) {
      const password = body.generate_password ? randomCode(3, 4) : body.password;
      if (typeof password !== 'string' || password.length < 10 || password.length > 72) throw fail('Password must be between 10 and 72 characters.');
      await fn('student-account-manager', { student_id: Number(body.id), password });
      return { ok: true, credentials: { password } };
    },
    async 'student-delete'(body) {
      const rows = await query({ table: 'students', action: 'delete', filters: [eq('id', Number(body.id))], returning: 'id' });
      if (!rows?.length) throw fail('Student not found.', 'not_found', 404);
      return { ok: true };
    },
    async 'students-import'(body) {
      const results = [];
      let created = 0;
      for (const [i, row] of (body.rows || []).entries()) {
        try {
          const r = await handlers['student-save']({ ...row, id: '' });
          results.push({ row: i + 1, ok: true, student_code: r.student.student_code, student_name: r.student.student_name });
          created++;
        } catch (error) { results.push({ row: i + 1, ok: false, error: error.message }); }
      }
      return { created, failed: results.length - created, results };
    },
    async 'card-replace'(body) { await assignCard(body.student_id, body.card_uid); return { ok: true }; },
    async 'card-assign'(body) { await assignCard(body.student_id, body.card_uid); return { ok: true }; },
    async 'card-active'(body) {
      const [c] = (await select('student_rfid_cards', 'id,student_id', [eq('id', Number(body.id))])) || [];
      if (!c) throw fail('Card not found.', 'not_found', 404);
      if (body.active) await query({ table: 'student_rfid_cards', action: 'update', values: { active: false }, filters: [eq('student_id', c.student_id), eq('active', true)] });
      await query({ table: 'student_rfid_cards', action: 'update', values: { active: Boolean(body.active) }, filters: [eq('id', c.id)] });
      return { ok: true };
    },

    // ------------------------------------------------- attendance and RFID
    async 'attendance-records'(body) {
      const date = body.date || today();
      const [students, recs] = await Promise.all([allStudents(), select('attendance_records', 'id,student_code,status,is_late,source,scanned_at,device_id,created_at', [eq('attendance_date', date)])]);
      const byCode = Object.fromEntries((recs || []).map(r => [r.student_code, r]));
      const s = (body.search || '').toLowerCase();
      return { date, records: students.filter(x => (!body.class_name || x.class_name === body.class_name) && (!s || [x.student_name, x.student_code].some(v => String(v).toLowerCase().includes(s))))
        .map(x => ({ student_id: x.id, student_code: x.student_code, student_name: x.student_name, class_name: x.class_name, ...(byCode[x.student_code] || {}), id: byCode[x.student_code]?.id || null })) };
    },
    async 'attendance-correct'(body) {
      if (!['Present', 'Absent', 'Leave'].includes(body.status)) throw fail('Status must be Present, Absent or Leave.');
      if (!body.date || body.date > today()) throw fail('Attendance cannot be recorded for a future date.');
      const late = body.status === 'Present' && body.is_late === true;
      const [r] = (await select('attendance_records', 'id,status,is_late', [eq('student_code', body.student_code), eq('attendance_date', body.date)])) || [];
      if (r) await query({ table: 'attendance_records', action: 'update', values: { status: body.status, is_late: late }, filters: [eq('id', r.id)] });
      else await query({ table: 'attendance_records', action: 'insert', values: { student_code: body.student_code, attendance_date: body.date, status: body.status, is_late: late, source: 'manual' } });
      return { ok: true };
    },
    async 'attendance-delete'(body) { await query({ table: 'attendance_records', action: 'delete', filters: [eq('id', Number(body.id))] }); return { ok: true }; },
    async 'attendance-live'(body) {
      const day = today();
      const [students, recs, scans, devices] = await Promise.all([allStudents(), select('attendance_records', 'student_code,status,is_late,source', [eq('attendance_date', day)]),
        scansSince(day, Number(body.since_id) ? [{ column: 'id', op: 'gt', value: Number(body.since_id) }] : []), devicesNow()]);
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      const t = { students: students.length, present: 0, late: 0, absent: 0, leave: 0, rfid: 0 };
      (recs || []).forEach(r => { if (r.status === 'Present') { t.present++; if (r.is_late) t.late++; } if (r.status === 'Absent') t.absent++; if (r.status === 'Leave') t.leave++; if (r.source === 'rfid') t.rfid++; });
      return { date: day, today: t, devices, taps: scans.slice(0, 100).map(s => ({ ...s, student_name: byId[s.student_id]?.student_name, class_name: byId[s.student_id]?.class_name, student_code: byId[s.student_id]?.student_code })) };
    },
    async 'attendance-student'(body) {
      const [s] = (await select('students', 'id,student_code,student_name,class_name', [eq('id', Number(body.id))])) || [];
      if (!s) throw fail('Student not found.', 'not_found', 404);
      const from = body.from || addDays(today(), -89), to = body.to || today();
      const [records, taps] = await Promise.all([recordsBetween(from, to, [eq('student_code', s.student_code)]),
        select('rfid_scan_events', 'scanned_at,device_id,result,card_uid', [eq('student_id', s.id), { column: 'attendance_date', op: 'gte', value: from }], [{ column: 'scanned_at', ascending: false }], 500).catch(() => [])]);
      return { student: s, records, taps, corrections: [] };
    },
    async absentees(body) {
      const days = Math.min(365, Math.max(1, Number(body.days) || 30)), min = Math.max(1, Number(body.min) || 3), to = today(), from = addDays(to, -(days - 1));
      const [students, recs] = await Promise.all([allStudents(), recordsBetween(from, to)]);
      return { from, to, days, min, students: students.filter(s => !body.class_name || s.class_name === body.class_name).map(s => {
        const rs = recs.filter(r => r.student_code === s.student_code).sort((a, b) => (a.attendance_date < b.attendance_date ? 1 : -1));
        const absent = rs.filter(r => r.status === 'Absent'), lastPresent = rs.find(r => r.status === 'Present')?.attendance_date || '';
        return { id: s.id, student_code: s.student_code, student_name: s.student_name, class_name: s.class_name, days_marked: rs.length, present: rs.filter(r => r.status === 'Present').length,
          absent: absent.length, leave: rs.filter(r => r.status === 'Leave').length, late: rs.filter(r => r.status === 'Present' && r.is_late).length,
          last_absent: absent[0]?.attendance_date || null, absent_in_a_row: absent.filter(r => r.attendance_date > lastPresent).length };
      }).filter(x => x.absent >= min || x.late >= min).sort((a, b) => b.absent - a.absent || b.late - a.late) };
    },
    async 'rfid-overview'() {
      const day = today();
      const [devices, cards, students, scans] = await Promise.all([devicesNow(), activeCards(), allStudents(), scansSince(addDays(day, -14))]);
      const byId = Object.fromEntries(students.map(s => [String(s.id), s]));
      const active = new Set(cards.filter(c => c.active).map(c => c.card_uid));
      const withCard = new Set(cards.filter(c => c.active).map(c => String(c.student_id)));
      const unknown = {};
      scans.filter(s => s.result === 'unregistered_card' && !active.has(s.card_uid)).forEach(s => {
        const u = (unknown[s.card_uid] ||= { card_uid: s.card_uid, taps: 0, last_tap: s.scanned_at, device_id: s.device_id });
        u.taps++;
        if (s.scanned_at > u.last_tap) u.last_tap = s.scanned_at;
      });
      const named = s => ({ ...s, student_name: byId[String(s.student_id)]?.student_name, class_name: byId[String(s.student_id)]?.class_name });
      return {
        devices: devices.map(d => ({ ...d, taps_today: scans.filter(s => s.device_id === d.device_id && s.attendance_date === day).length })),
        cards: cards.filter(c => byId[String(c.student_id)]).map(c => ({ ...c, ...named(c), student_code: byId[String(c.student_id)].student_code, archived: false }))
          .sort((a, b) => Number(b.active) - Number(a.active) || String(a.class_name).localeCompare(String(b.class_name))),
        unknown: Object.values(unknown).sort((a, b) => (a.last_tap < b.last_tap ? 1 : -1)).slice(0, 50),
        repeats: scans.filter(s => s.result === 'already_marked' && s.attendance_date === day).map(named),
        errors: scans.filter(s => ['student_unavailable', 'unregistered_card'].includes(s.result) && s.attendance_date >= addDays(day, -7)).map(named),
        without_card: students.filter(s => !withCard.has(String(s.id))),
        duplicates: [],
      };
    },

    // ----------------------------------------------------------- academics
    async academics(body) {
      const from = body.from || addDays(today(), -365), to = body.to || today(), threshold = Number(body.threshold) || 40;
      const [students, marks] = await Promise.all([allStudents(), allMarks()]);
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      const m = marks.filter(x => byId[x.student_id] && x.assessed_on >= from && x.assessed_on <= to && (!body.class_name || byId[x.student_id].class_name === body.class_name)
        && (!body.subject || x.subject === body.subject) && (!body.exam_name || x.exam_name === body.exam_name)).map(x => ({ ...x, ...byId[x.student_id], id: x.id, pct: (100 * x.marks_obtained) / x.marks_total }));
      const group = key => Object.entries(m.reduce((a, x) => { (a[x[key]] ||= []).push(x); return a; }, {}));
      const pass = list => pct(list.filter(x => x.pct >= threshold).length, list.length);
      const perStudent = group('student_id').map(([id, list]) => ({ id: Number(id), student_code: list[0].student_code, student_name: list[0].student_name, class_name: list[0].class_name,
        marks: list.length, average: round1(avg(list.map(x => x.pct))), weakest_subject: [...list].sort((a, b) => a.pct - b.pct)[0].subject }));
      return {
        summary: { marks: m.length, students: new Set(m.map(x => x.student_id)).size, average: round1(avg(m.map(x => x.pct))), pass_rate: pass(m),
          highest: m.length ? round1(Math.max(...m.map(x => x.pct))) : null, lowest: m.length ? round1(Math.min(...m.map(x => x.pct))) : null },
        by_subject: group('subject').sort().map(([subject, list]) => ({ subject, marks: list.length, average: round1(avg(list.map(x => x.pct))), pass_rate: pass(list) })),
        by_class: group('class_name').sort().map(([class_name, list]) => ({ class_name, students: new Set(list.map(x => x.student_id)).size, average: round1(avg(list.map(x => x.pct))), pass_rate: pass(list) })),
        by_exam: group('exam_name').map(([exam_name, list]) => ({ exam_name, first_date: list.map(x => x.assessed_on).sort()[0], marks: list.length, average: round1(avg(list.map(x => x.pct))) }))
          .sort((a, b) => (a.first_date < b.first_date ? 1 : -1)).slice(0, 50),
        distribution: [['0–39', 0, 40], ['40–59', 40, 60], ['60–74', 60, 75], ['75–89', 75, 90], ['90–100', 90, 101]].map(([labelText, lo, hi]) => ({ label: labelText, marks: m.filter(x => x.pct >= lo && x.pct < hi).length })),
        support: perStudent.filter(x => x.average < threshold).sort((a, b) => a.average - b.average).slice(0, 200),
        top: [...perStudent].sort((a, b) => b.average - a.average).slice(0, 10),
        exams: [...new Set(marks.map(x => x.exam_name))].sort(),
      };
    },
    async 'marks-list'(body) {
      const [students, marks] = await Promise.all([allStudents(), allMarks()]);
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      const s = (body.search || '').toLowerCase();
      const rows = marks.filter(x => byId[x.student_id]).map(x => ({ ...x, student_code: byId[x.student_id].student_code, student_name: byId[x.student_id].student_name,
        class_name: byId[x.student_id].class_name, percent: pct(x.marks_obtained, x.marks_total), entered_by: 'Teacher' }))
        .filter(x => (!s || [x.student_name, x.student_code, x.exam_name].some(v => String(v).toLowerCase().includes(s))) && (!body.class_name || x.class_name === body.class_name)
          && (!body.subject || x.subject === body.subject) && (!body.exam_name || x.exam_name === body.exam_name));
      const offset = Number(body.offset) || 0, limit = Number(body.limit) || 200;
      return { total: rows.length, limit, offset, marks: rows.slice(offset, offset + limit) };
    },
    async 'mark-save'(body) {
      const values = { student_id: Number(body.student_id), exam_name: text(body.exam_name, 120, 'Exam', true), subject: text(body.subject, 80, 'Subject', true),
        marks_obtained: number(body.marks_obtained, 'Marks obtained'), marks_total: number(body.marks_total, 'Maximum marks'), assessed_on: body.assessed_on || today(),
        teacher_note: text(body.teacher_note, 500, 'Note') };
      if (!(values.marks_total > 0 && values.marks_total <= 1000)) throw fail('Maximum marks must be between 0.01 and 1000.');
      if (values.marks_obtained > values.marks_total) throw fail(`Marks obtained (${values.marks_obtained}) cannot be more than the maximum (${values.marks_total}).`);
      if (body.id) {
        await query({ table: 'student_marks', action: 'update', values, filters: [eq('id', body.id)] });
        return { ok: true, id: body.id };
      }
      const dup = (await select('student_marks', 'id,exam_name,subject', [eq('student_id', values.student_id)])) || [];
      if (dup.some(d => d.exam_name.toLowerCase() === values.exam_name.toLowerCase() && d.subject.toLowerCase() === values.subject.toLowerCase())) {
        throw fail(`This student already has a ${values.subject} mark for ${values.exam_name}. Edit that mark instead.`, 'conflict', 409);
      }
      const [row] = await query({ table: 'student_marks', action: 'insert', values, returning: 'id' });
      return { ok: true, id: row.id };
    },
    async 'mark-delete'(body) { await query({ table: 'student_marks', action: 'delete', filters: [eq('id', body.id)] }); return { ok: true }; },
    async 'assignment-completion'(body) {
      const day = today(), from = body.from || addDays(day, -30), to = body.to || addDays(day, 14);
      const [students, assignments, updates] = await Promise.all([allStudents(), select('assignments', 'id,title,subject,due_date,target_code,created_at', [], [{ column: 'due_date', ascending: false }]),
        select('student_updates', 'assignment_id,student_code,status,updated_at', [{ column: 'status', op: 'in', value: ['Completed', 'Not Completed'] }], [{ column: 'updated_at', ascending: false }])]);
      const latest = {};
      (updates || []).forEach(u => { latest[u.assignment_id + '|' + u.student_code] ||= u.status; });
      const inRange = (assignments || []).filter(a => { const d = a.due_date || String(a.created_at).slice(0, 10); return d >= from && d <= to; });
      const reach = a => students.filter(s => (a.target_code === 'ALL' || a.target_code === 'CLASS:' + s.class_name || a.target_code === s.student_code) && (!body.class_name || s.class_name === body.class_name));
      const pairs = inRange.flatMap(a => reach(a).map(s => ({ a, s, done: latest[a.id + '|' + s.student_code] === 'Completed' })));
      const byClass = {};
      pairs.forEach(p => { const c = (byClass[p.s.class_name] ||= { class_name: p.s.class_name, ids: new Set(), assigned: 0, completed: 0, overdue: 0 }); c.ids.add(p.a.id); c.assigned++; if (p.done) c.completed++; else if (p.a.due_date && p.a.due_date < day) c.overdue++; });
      const behind = {};
      pairs.filter(p => p.a.due_date && p.a.due_date < day).forEach(p => { const b = (behind[p.s.id] ||= { id: p.s.id, student_code: p.s.student_code, student_name: p.s.student_name, class_name: p.s.class_name, pending: 0, assigned: 0 }); b.assigned++; if (!p.done) b.pending++; });
      return { from, to, today: day,
        assignments: inRange.map(a => { const list = pairs.filter(p => p.a.id === a.id); return { ...a, set_by: '', assigned: list.length, completed: list.filter(p => p.done).length }; }).filter(a => !body.class_name || a.assigned),
        by_class: Object.values(byClass).sort((a, b) => a.class_name.localeCompare(b.class_name)).map(({ ids, ...c }) => ({ ...c, assignments: ids.size })),
        behind: Object.values(behind).filter(b => b.pending).sort((a, b) => b.pending - a.pending).slice(0, 100) };
    },
    async 'assignment-detail'(body) {
      const [[a], students, updates] = await Promise.all([select('assignments', 'id,title,subject,due_date,target_code,created_at', [eq('id', Number(body.id))]), allStudents(),
        select('student_updates', 'student_code,status,student_note,updated_at', [eq('assignment_id', Number(body.id))], [{ column: 'updated_at', ascending: false }])]);
      if (!a) throw fail('Assignment not found.', 'not_found', 404);
      return { assignment: a, students: students.filter(s => a.target_code === 'ALL' || a.target_code === 'CLASS:' + s.class_name || a.target_code === s.student_code).map(s => {
        const mine = (updates || []).filter(u => u.student_code === s.student_code);
        return { id: s.id, student_code: s.student_code, student_name: s.student_name, class_name: s.class_name,
          status: mine.find(u => ['Completed', 'Not Completed'].includes(u.status))?.status || 'No response', student_note: mine.find(u => u.student_note)?.student_note || '' };
      }) };
    },

    // ---------------------------------------------------------- examinations
    async 'exams-list'(body) {
      const [exams, targets, students, marks] = await Promise.all([select('nexora_exams', 'id,title,subject,instructions,starts_at,duration_minutes,status,created_by_role,created_at', [], [{ column: 'starts_at', ascending: false }]),
        select('nexora_exam_targets', 'exam_id,student_id'), allStudents(), select('student_marks', 'student_id,exam_name,subject')]);
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      const s = (body.search || '').toLowerCase();
      return { exams: (exams || []).map(e => {
        const ids = targets.filter(t => t.exam_id === e.id).map(t => t.student_id);
        const max = MAX_RE.exec(e.instructions || '');
        return { ...e, instructions: (e.instructions || '').replace(MAX_RE, ''), max_marks: max ? Number(max[1]) : null, results_status: 'not_applicable',
          class_names: [...new Set(ids.map(i => byId[i]?.class_name).filter(Boolean))].sort(), students: ids.length,
          marks_entered: marks.filter(m => ids.includes(m.student_id) && m.exam_name.toLowerCase() === e.title.toLowerCase() && m.subject.toLowerCase() === e.subject.toLowerCase()).length };
      }).filter(e => (!s || [e.title, e.subject].some(v => v.toLowerCase().includes(s))) && (!body.status || e.status === body.status) && (!body.class_name || e.class_names.includes(body.class_name))) };
    },
    async 'exam-save'(body) {
      const title = text(body.title, 160, 'Exam name', true), subject = text(body.subject, 80, 'Subject', true), classes = body.class_names || [];
      const minutes = Number(body.duration_minutes), max = number(body.max_marks, 'Maximum marks');
      if (!classes.length) throw fail('Choose at least one class.');
      if (!body.starts_at) throw fail('Choose the date and time.');
      if (!(minutes >= 5 && minutes <= 600)) throw fail('The duration is 5 to 600 minutes.');
      if (!(max > 0 && max <= 1000)) throw fail('Maximum marks must be between 0.01 and 1000.');
      const { exams } = await handlers['exams-list']({});
      const clash = exams.find(e => e.id !== body.id && e.status !== 'cancelled' && e.title.toLowerCase() === title.toLowerCase() && e.subject.toLowerCase() === subject.toLowerCase()
        && (!e.class_names.length || e.class_names.some(c => classes.includes(c))));
      if (clash) throw fail(`${clash.title} – ${clash.subject} already exists for one of these classes. Edit that exam instead.`, 'duplicate_exam', 409);
      const start = new Date(body.starts_at).getTime(), end = start + minutes * 60000;
      const timeClash = exams.find(e => e.id !== body.id && e.status !== 'cancelled' && e.class_names.some(c => classes.includes(c))
        && new Date(e.starts_at).getTime() < end && start < new Date(e.starts_at).getTime() + e.duration_minutes * 60000);
      if (timeClash) throw fail(`${timeClash.class_names.find(c => classes.includes(c))} already has ${timeClash.title} – ${timeClash.subject} at that time.`, 'conflict', 409);
      const values = { title, subject, starts_at: new Date(body.starts_at).toISOString(), duration_minutes: minutes, status: body.status === 'published' ? 'published' : 'draft',
        instructions: `${(body.instructions || '').trim()}\n\nMaximum marks: ${max}`.trim() };
      let id = body.id;
      if (id) await query({ table: 'nexora_exams', action: 'update', values, filters: [eq('id', id)] });
      else id = (await query({ table: 'nexora_exams', action: 'insert', values, returning: 'id' }))[0].id;
      const students = (await allStudents()).filter(s => classes.includes(s.class_name));
      const current = (await select('nexora_exam_targets', 'id,student_id', [eq('exam_id', id)])) || [];
      const wanted = new Set(students.map(s => s.id));
      const remove = current.filter(t => !wanted.has(t.student_id)).map(t => t.id);
      if (remove.length) await query({ table: 'nexora_exam_targets', action: 'delete', filters: [{ column: 'id', op: 'in', value: remove }] });
      const have = new Set(current.map(t => t.student_id));
      const add = students.filter(s => !have.has(s.id)).map(s => ({ exam_id: id, student_id: s.id }));
      if (add.length) await query({ table: 'nexora_exam_targets', action: 'insert', values: add });
      if (values.status === 'published' && body.announce) {
        for (const c of classes) await fn('push-notify', { action: 'broadcast', audience: 'all', target: 'CLASS:' + c, title: `Exam: ${title} – ${subject}`,
          message: `${title} – ${subject} on ${new Date(values.starts_at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} (${minutes} min).` }).catch(() => {});
      }
      return { ok: true, id, students: students.length };
    },
    async 'exam-status'(body) {
      if (!['draft', 'published', 'cancelled'].includes(body.status)) throw fail('Choose draft, published or cancelled.');
      await query({ table: 'nexora_exams', action: 'update', values: { status: body.status }, filters: [eq('id', body.id)] });
      return { ok: true };
    },
    async 'exam-delete'(body) { await query({ table: 'nexora_exams', action: 'delete', filters: [eq('id', body.id)] }); return { ok: true }; },
    async 'exam-results'(body) {
      const { exams } = await handlers['exams-list']({});
      const e = exams.find(x => x.id === body.id);
      if (!e) throw fail('Exam not found.', 'not_found', 404);
      const [targets, students, marks] = await Promise.all([select('nexora_exam_targets', 'student_id', [eq('exam_id', e.id)]), allStudents(),
        select('student_marks', 'id,student_id,exam_name,subject,marks_obtained,marks_total,teacher_note,created_at', [], [{ column: 'created_at', ascending: false }])]);
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      const results = targets.filter(t => byId[t.student_id]).map(t => {
        const m = marks.find(x => x.student_id === t.student_id && x.exam_name.toLowerCase() === e.title.toLowerCase() && x.subject.toLowerCase() === e.subject.toLowerCase());
        const s = byId[t.student_id];
        return { student_id: s.id, student_code: s.student_code, student_name: s.student_name, class_name: s.class_name, mark_id: m?.id || null,
          marks_obtained: m ? m.marks_obtained : null, marks_total: m ? m.marks_total : null, percent: m ? pct(m.marks_obtained, m.marks_total) : null, teacher_note: m?.teacher_note || null };
      }).sort((a, b) => a.class_name.localeCompare(b.class_name) || a.student_name.localeCompare(b.student_name));
      const got = results.filter(r => r.percent !== null).map(r => r.percent);
      return { exam: e, results, stats: { students: results.length, entered: got.length, average: round1(avg(got)), highest: got.length ? Math.max(...got) : null,
        lowest: got.length ? Math.min(...got) : null, passed: got.filter(x => x >= 40).length } };
    },
    async 'exam-marks-save'(body) {
      const { exam: e, results } = await handlers['exam-results']({ id: body.id });
      if (!e.max_marks) throw fail('Set the maximum marks of this exam first (edit the exam).');
      let saved = 0, cleared = 0;
      for (const item of body.marks || []) {
        const row = results.find(r => String(r.student_id) === String(item.student_id));
        if (!row) throw fail('One of the students does not take this exam. Reload the page and try again.');
        const value = String(item.marks_obtained ?? '').trim();
        if (!value) {
          if (row.mark_id) { await query({ table: 'student_marks', action: 'delete', filters: [eq('id', row.mark_id)] }); cleared++; }
          continue;
        }
        const got = number(value, 'Marks');
        if (got > e.max_marks) throw fail(`${got} is more than the maximum of ${e.max_marks} (${row.student_name}).`);
        if (row.mark_id) await query({ table: 'student_marks', action: 'update', values: { marks_obtained: got, marks_total: e.max_marks }, filters: [eq('id', row.mark_id)] });
        else await query({ table: 'student_marks', action: 'insert', values: { student_id: row.student_id, exam_name: e.title, subject: e.subject, marks_obtained: got, marks_total: e.max_marks, assessed_on: today() } });
        saved++;
      }
      return { ok: true, saved, cleared };
    },

    // ------------------------------------------------------------- timetable
    async 'timetable-list'() {
      const periods = ((await select('pulse_timetable', 'id,day_of_week,period_type,title,start_time,end_time,room,note,updated_at')) || [])
        .map(p => ({ ...p, class_name: null, teacher_id: null, teacher_name: null, subject: null, published: true }))
        .sort((a, b) => DAYS.indexOf(a.day_of_week) - DAYS.indexOf(b.day_of_week) || String(a.start_time).localeCompare(String(b.start_time)));
      const conflicts = [];
      periods.forEach((a, i) => periods.slice(i + 1).forEach(b => {
        if (a.day_of_week === b.day_of_week && a.start_time < b.end_time && b.start_time < a.end_time) {
          conflicts.push({ kind: 'class', who: 'Whole school', day_of_week: a.day_of_week, a_title: a.title, a_start: a.start_time, a_end: a.end_time, b_title: b.title, b_start: b.start_time, b_end: b.end_time });
        }
      }));
      return { periods, conflicts, drafts: 0 };
    },
    async 'timetable-save'(body) {
      if (!DAYS.includes(body.day_of_week)) throw fail('Choose the day.');
      if (!/^([01]\d|2[0-3]):[0-5]\d/.test(body.start_time || '') || !/^([01]\d|2[0-3]):[0-5]\d/.test(body.end_time || '')) throw fail('Times look like 09:30.');
      if (body.end_time <= body.start_time) throw fail('The period must end after it starts.');
      const values = { day_of_week: body.day_of_week, period_type: body.period_type || 'class', title: text(body.title, 80, 'Title', true), start_time: body.start_time, end_time: body.end_time,
        room: text(body.room, 50, 'Room') || '', note: text(body.note, 140, 'Note') || '', updated_by: userId() };
      const { periods } = await handlers['timetable-list']();
      const clash = periods.find(p => p.id !== body.id && p.day_of_week === values.day_of_week && String(p.start_time).slice(0, 5) < values.end_time && values.start_time < String(p.end_time).slice(0, 5));
      if (clash) throw fail(`Timetable conflict: ${clash.title} is already on ${clash.day_of_week} ${String(clash.start_time).slice(0, 5)}–${String(clash.end_time).slice(0, 5)}.`, 'conflict', 409);
      if (body.id) await query({ table: 'pulse_timetable', action: 'update', values: { ...values, updated_at: new Date().toISOString() }, filters: [eq('id', body.id)] });
      else await query({ table: 'pulse_timetable', action: 'insert', values });
      return { ok: true };
    },
    async 'timetable-delete'(body) { await query({ table: 'pulse_timetable', action: 'delete', filters: [eq('id', body.id)] }); return { ok: true }; },

    // --------------------------------------------------------- notifications
    async 'notifications-overview'() { return { staff: true, configured: true, devices: [], prefs: {}, totals: { sent_30d: null, delivery_rate: null, scheduled: null }, history: [] }; },
    async 'notify-send'(body) {
      const audience = (body.audience || []).filter(a => a !== 'teachers');
      if (!audience.length) throw fail('On the current server, notifications go to students and/or parents.');
      const who = audience.length === 2 ? 'all' : audience[0];
      let targets = ['ALL'];
      if (body.target === 'classes') targets = (body.class_names || []).map(c => 'CLASS:' + c);
      if (body.target === 'students') {
        const students = await allStudents();
        targets = students.filter(s => (body.student_ids || []).map(String).includes(String(s.id))).map(s => s.student_code);
      }
      if (!targets.length) throw fail('Choose who receives it.');
      let sent = 0, devices = 0;
      for (const target of targets) {
        const r = await fn('push-notify', { action: 'broadcast', audience: who, target, title: (body.priority === 'urgent' ? '⚠️ ' : '') + String(body.title || '').slice(0, 78), message: body.message });
        sent += r.sent || 0;
        devices += r.devices || 0;
      }
      return { ok: true, push_result: { sent, devices } };
    },

    // --------------------------------------------------------- announcements
    // Needs db/migrations/20261209120000_hub_code_announcements.sql (row-level
    // security lets this account manage announcements); canAnnounce() checks.
    async 'announcements-list'() {
      const rows = (await select('announcements', ANNOUNCEMENT_COLUMNS, [], [{ column: 'publish_at', ascending: false }])) || [];
      return { announcements: rows.map(a => ({ ...a, audience: a.audience || [], state: announcementState(a), students: null })), history: [], devices: [] };
    },
    async 'announcement-save'(body) {
      if (body.target === 'students') throw fail('Announcements go to everyone or to one class. To reach chosen students, send a notification instead.');
      const classes = body.target === 'classes' ? (body.class_names || []) : [];
      if (body.target === 'classes' && classes.length !== 1) throw fail('Choose one class (an announcement goes to everyone or to one class at a time).');
      const audience = (body.audience || []).filter(a => ['students', 'parents', 'teachers'].includes(a));
      if (!audience.length) throw fail('Choose who sees it.');
      const publishAt = body.publish_at ? new Date(body.publish_at) : new Date();
      const expiresAt = body.expires_at ? new Date(body.expires_at) : null;
      if (Number.isNaN(publishAt.getTime()) || (expiresAt && Number.isNaN(expiresAt.getTime()))) throw fail('Check the dates.');
      if (expiresAt && expiresAt <= publishAt) throw fail('The expiry must be after the publish time.');
      const values = { title: text(body.title, 160, 'Title', true), body: text(body.body, 5000, 'Message', true), audience, class_name: classes[0] || null,
        pinned: Boolean(body.pinned), published: Boolean(body.published), publish_at: publishAt.toISOString(), expires_at: expiresAt ? expiresAt.toISOString() : null };
      if (body.id) await query({ table: 'announcements', action: 'update', values: { ...values, updated_at: new Date().toISOString() }, filters: [eq('id', Number(body.id))] });
      else await query({ table: 'announcements', action: 'insert', values });
      let push_result;
      if (values.published && body.push) {
        const who = audience.filter(a => a !== 'teachers');
        if (publishAt > new Date()) push_result = { skipped: 'It appears in the portals at the publish time.' };
        else if (!who.length) push_result = { skipped: 'Shown in the portals.' };
        else {
          try {
            const r = await fn('push-notify', { action: 'broadcast', audience: who.length === 2 ? 'all' : who[0], target: values.class_name ? 'CLASS:' + values.class_name : 'ALL',
              title: values.title.slice(0, 78), message: values.body.slice(0, 240) });
            push_result = { sent: r.sent || 0, devices: r.devices || 0 };
          } catch (error) {
            push_result = { skipped: 'Shown in the portals; the phone notification could not be sent.', error: true };
          }
        }
      }
      return { ok: true, push_result };
    },
    async 'announcement-withdraw'(body) {
      await query({ table: 'announcements', action: 'update', values: { published: false, updated_at: new Date().toISOString() }, filters: [eq('id', Number(body.id))] });
      return { ok: true };
    },
    async 'announcement-delete'(body) {
      await query({ table: 'announcements', action: 'delete', filters: [eq('id', Number(body.id))] });
      return { ok: true };
    },

    // ---------------------------------------------------------------- reports
    async report(body) {
      const from = body.from || addDays(today(), -29), to = body.to || today(), cls = body.class_name || '';
      const students = await allStudents();
      const inClass = s => !cls || s.class_name === cls;
      const byCode = Object.fromEntries(students.map(s => [s.student_code, s]));
      const byId = Object.fromEntries(students.map(s => [s.id, s]));
      const rate = list => pct(list.filter(r => r.status === 'Present').length, list.length);
      const out = (columns, rows) => ({ columns, rows, from, to });
      const kind = body.kind;
      if (kind === 'students') return out(['student_code', 'student_name', 'class_name', 'grade', 'division', 'guardian_name', 'guardian_phone', 'has_login'],
        students.filter(inClass).map(s => ({ ...s, has_login: Boolean(s.auth_user_id) })));
      if (kind.startsWith('attendance_')) {
        const recs = (await recordsBetween(kind === 'attendance_daily' ? to : from, to)).filter(r => byCode[r.student_code] && inClass(byCode[r.student_code]));
        if (kind === 'attendance_daily') {
          const mine = Object.fromEntries(recs.map(r => [r.student_code, r]));
          return out(['class_name', 'student_code', 'student_name', 'status', 'late', 'source', 'tap_time'], students.filter(inClass).map(s => {
            const r = mine[s.student_code];
            return { class_name: s.class_name, student_code: s.student_code, student_name: s.student_name, status: r?.status || 'Not marked', late: Boolean(r?.is_late), source: r?.source || null,
              tap_time: r?.scanned_at ? new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' }).format(new Date(r.scanned_at)) : null };
          }));
        }
        if (kind === 'attendance_register') return out(['date', 'class_name', 'student_code', 'student_name', 'status', 'late', 'source', 'reader'],
          recs.map(r => ({ date: r.attendance_date, class_name: byCode[r.student_code].class_name, student_code: r.student_code, student_name: byCode[r.student_code].student_name, status: r.status, late: r.is_late, source: r.source, reader: r.device_id })));
        if (kind === 'attendance_students') return out(['class_name', 'student_code', 'student_name', 'days_recorded', 'present', 'late', 'absent', 'leave', 'attendance_rate'],
          students.filter(inClass).map(s => { const rs = recs.filter(r => r.student_code === s.student_code);
            return { class_name: s.class_name, student_code: s.student_code, student_name: s.student_name, days_recorded: rs.length, present: rs.filter(r => r.status === 'Present').length,
              late: rs.filter(r => r.status === 'Present' && r.is_late).length, absent: rs.filter(r => r.status === 'Absent').length, leave: rs.filter(r => r.status === 'Leave').length, attendance_rate: rate(rs) }; }));
        if (kind === 'attendance_classes') return out(['class_name', 'students', 'school_days', 'present', 'late', 'absent', 'leave', 'attendance_rate'],
          classesOf(students.filter(inClass)).map(c => { const rs = recs.filter(r => byCode[r.student_code].class_name === c);
            return { class_name: c, students: students.filter(s => s.class_name === c).length, school_days: new Set(rs.map(r => r.attendance_date)).size, present: rs.filter(r => r.status === 'Present').length,
              late: rs.filter(r => r.status === 'Present' && r.is_late).length, absent: rs.filter(r => r.status === 'Absent').length, leave: rs.filter(r => r.status === 'Leave').length, attendance_rate: rate(rs) }; }));
        if (kind === 'attendance_days') {
          const days = [];
          for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
          return out(['date', 'present', 'late', 'absent', 'leave', 'by_rfid', 'attendance_rate'], days.map(d => { const rs = recs.filter(r => r.attendance_date === d);
            return { date: d, present: rs.filter(r => r.status === 'Present').length, late: rs.filter(r => r.status === 'Present' && r.is_late).length, absent: rs.filter(r => r.status === 'Absent').length,
              leave: rs.filter(r => r.status === 'Leave').length, by_rfid: rs.filter(r => r.source === 'rfid').length, attendance_rate: rate(rs) }; }));
        }
        if (kind === 'attendance_months') {
          const groups = {};
          recs.forEach(r => { (groups[r.attendance_date.slice(0, 7) + '|' + byCode[r.student_code].class_name] ||= []).push(r); });
          return out(['month', 'class_name', 'school_days', 'present', 'late', 'absent', 'leave', 'attendance_rate'], Object.entries(groups).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([k, rs]) => {
            const [month, class_name] = k.split('|');
            return { month, class_name, school_days: new Set(rs.map(r => r.attendance_date)).size, present: rs.filter(r => r.status === 'Present').length, late: rs.filter(r => r.status === 'Present' && r.is_late).length,
              absent: rs.filter(r => r.status === 'Absent').length, leave: rs.filter(r => r.status === 'Leave').length, attendance_rate: rate(rs) };
          }));
        }
      }
      if (kind === 'class_performance' || kind === 'student_performance') {
        const marks = (await allMarks()).filter(m => byId[m.student_id] && inClass(byId[m.student_id]) && m.assessed_on >= from && m.assessed_on <= to).map(m => ({ ...m, pct: (100 * m.marks_obtained) / m.marks_total }));
        if (kind === 'class_performance') return out(['class_name', 'students_assessed', 'marks', 'average_percent', 'pass_rate', 'highest', 'lowest'],
          classesOf(students.filter(inClass)).map(c => { const ms = marks.filter(m => byId[m.student_id].class_name === c);
            return { class_name: c, students_assessed: new Set(ms.map(m => m.student_id)).size, marks: ms.length, average_percent: round1(avg(ms.map(m => m.pct))),
              pass_rate: pct(ms.filter(m => m.pct >= 40).length, ms.length), highest: ms.length ? round1(Math.max(...ms.map(m => m.pct))) : null, lowest: ms.length ? round1(Math.min(...ms.map(m => m.pct))) : null }; }));
        return out(['class_name', 'student_code', 'student_name', 'marks', 'average_percent', 'strongest_subject', 'weakest_subject'],
          students.filter(inClass).map(s => { const ms = marks.filter(m => m.student_id === s.id).sort((a, b) => b.pct - a.pct);
            return ms.length && { class_name: s.class_name, student_code: s.student_code, student_name: s.student_name, marks: ms.length, average_percent: round1(avg(ms.map(m => m.pct))),
              strongest_subject: ms[0].subject, weakest_subject: ms[ms.length - 1].subject }; }).filter(Boolean));
      }
      if (kind === 'exam_results') {
        const { exams } = await handlers['exams-list']({});
        const chosen = body.exam_id ? exams.filter(e => e.id === body.exam_id) : exams.filter(e => e.starts_at.slice(0, 10) >= from && e.starts_at.slice(0, 10) <= to);
        const rows = [];
        for (const e of chosen) {
          const r = await handlers['exam-results']({ id: e.id });
          r.results.filter(x => !cls || x.class_name === cls).forEach(x => rows.push({ exam: e.title, subject: e.subject, exam_date: e.starts_at.slice(0, 10), class_name: x.class_name,
            student_code: x.student_code, student_name: x.student_name, marks_obtained: x.marks_obtained, maximum: x.marks_total ?? e.max_marks, percent: x.percent }));
        }
        return out(['exam', 'subject', 'exam_date', 'class_name', 'student_code', 'student_name', 'marks_obtained', 'maximum', 'percent'], rows);
      }
      if (kind === 'rfid_activity') {
        const scans = (await scansSince(from)).filter(s => s.attendance_date <= to);
        const groups = {};
        scans.forEach(s => { (groups[s.attendance_date + '|' + s.device_id] ||= []).push(s); });
        return out(['date', 'reader', 'taps', 'marked_present', 'repeat_taps', 'unknown_cards', 'errors', 'late'], Object.entries(groups).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([k, list]) => {
          const [date, reader] = k.split('|');
          return { date, reader, taps: list.length, marked_present: list.filter(s => s.result === 'present_marked').length, repeat_taps: list.filter(s => s.result === 'already_marked').length,
            unknown_cards: list.filter(s => s.result === 'unregistered_card').length, errors: list.filter(s => s.result === 'student_unavailable').length, late: list.filter(s => s.is_late).length };
        }));
      }
      throw needsUpdate('This report');
    },

    // --------------------------------------------------------------- settings
    async 'settings-get'() {
      const [a] = (await select('attendance_settings', 'late_after,leaderboard_for_students').catch(() => [])) || [];
      return { attendance: a ? { late_after: String(a.late_after).slice(0, 5), leaderboard_for_students: a.leaderboard_for_students } : {} };
    },
    async 'settings-save'(body) {
      if (body.key !== 'attendance') throw needsUpdate('School settings');
      const late = body.value?.late_after;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(late || '')) throw fail('Late after must be a time like 08:15.');
      await query({ table: 'attendance_settings', action: 'update', values: { late_after: late, leaderboard_for_students: body.value.leaderboard_for_students !== false, updated_by: userId(), updated_at: new Date().toISOString() },
        filters: [eq('id', true)] });
      return { ok: true };
    },
  };

  window.PHStaff = {
    setBase(url) { base = url; },
    hasSession: () => Boolean(read()),
    // Whether this database lets the account manage announcements: an update
    // that matches nothing succeeds with the permission and is refused without.
    async canAnnounce() {
      try { await query({ table: 'announcements', action: 'update', values: { pinned: false }, filters: [eq('id', -1)] }); return true; } catch { return false; }
    },
    async login({ login_code, secret_code }) {
      const r = await post('/api/auth/teacher-login', { login_code: String(login_code || '').trim(), access_code: String(secret_code || '') }).catch(error => {
        if (error.status === 401 || error.status === 400) throw fail('The codes are not correct.', 'invalid_credentials', 401);
        throw error;
      });
      const role = r.user?.app_metadata?.role;
      if (!(r.user?.email?.toLowerCase() === 'teacher@auraway.app' || ['teacher', 'school_admin'].includes(role))) throw fail('These codes cannot open the Principal Hub.', 'forbidden', 403);
      write(r);
      return { token: 'staff', expires_at: r.session_expires_at, idle_minutes: 30, admin: { display_name: hubName(r.user.user_metadata?.display_name) } };
    },
    async call(action, body) {
      if (!handlers[action]) {
        const names = { 'teachers-list': 'Teacher management', 'parents-list': 'Parent records', 'announcements-list': 'Announcements', 'audit-log': 'The audit trail' };
        throw needsUpdate(names[action] || 'This part');
      }
      return handlers[action](JSON.parse(JSON.stringify(body || {})));
    },
  };
})();

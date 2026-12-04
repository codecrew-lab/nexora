// NEXORA Principal Hub: current-server mode.
//
// Until the NEXORA server is updated (POST /api/principal/*), the hub talks to
// the Admin Hub backend that already runs inside the database, through the
// server's existing /api/rpc/nexora_admin_api endpoint, and signs in with the
// Admin Hub's three codes (school code, admin login code, secret code). Every
// check still happens in the database. Passwords and teacher access codes are
// bcrypt-hashed in the browser (vendor/bcrypt.js) because that backend expects
// hashes. Sections the old backend does not have answer with a clear
// "needs the server update" message, and principal-hub.js hides them.
//
// When the updated server is deployed the hub detects it and stops using this file.
(function () {
  'use strict';

  const STATUS = {
    admin_session_required: 401, admin_session_expired: 401, invalid_credentials: 401, invalid_code: 401, challenge_expired: 401,
    account_locked: 423, too_many_attempts: 429, not_configured: 503, forbidden: 403, step_up_required: 403,
    not_found: 404, conflict: 409, card_in_use: 409, file_too_large: 413, internal_error: 500, needs_update: 501,
  };
  const EXPIRES_KEY = 'nexora-principal-expires';
  const fail = (message, code, status) => Object.assign(new Error(message), { code, status: status ?? STATUS[code] ?? 400 });
  const needsUpdate = what => fail(`${what} arrives with the NEXORA server update. Everything else works on the current server.`, 'needs_update');
  const pad = n => String(n).padStart(2, '0');
  const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function randomCode(groups, size, prefix) {
    const bytes = new Uint8Array(groups * size);
    crypto.getRandomValues(bytes);
    const parts = prefix ? [prefix] : [];
    for (let g = 0; g < groups; g++) parts.push(Array.from(bytes.slice(g * size, g * size + size), b => ALPHABET[b % 32]).join(''));
    return parts.join('-');
  }
  async function bcryptHash(text) {
    if (!window.bcrypt?.hash) throw fail('The password tool did not load. Reload the page and try again.', 'internal_error');
    return window.bcrypt.hash(text, 10);
  }

  let base = '';
  async function rpc(action, token, body = {}) {
    let response;
    try {
      response = await fetch(base + '/api/rpc/nexora_admin_api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_action: action, p_token: token || null, p_body: body }),
      });
    } catch {
      throw fail('Could not reach the NEXORA server. Check the internet connection and try again.', 'network', 0);
    }
    let json = null;
    try { json = await response.json(); } catch {}
    if (!response.ok) {
      const e = json?.error || {};
      throw fail(e.message || `The request failed (${response.status}).`, e.code || '', response.status);
    }
    const data = json?.data;
    if (data && data.error) throw fail(data.error.message || 'The request failed.', data.error.code || 'invalid_input');
    return data;
  }
  const optional = async (action, token, body) => { try { return await rpc(action, token, body); } catch { return null; } };

  const teacherRow = t => ({ ...t, status: t.active === false ? 'inactive' : 'active', teacher_code: '', responsibilities: null });
  const state = a => (!a.published ? 'draft' : a.expires_at && new Date(a.expires_at) <= new Date() ? 'expired' : new Date(a.publish_at) > new Date() ? 'scheduled' : 'live');
  const VIEW = { security: 'audit', admins: 'audit', absentees: 'attendance', assignments: 'academics' };
  const within = (value, from, to) => (!from || value >= from) && (!to || value <= to);

  async function prepareStudentPassword(body) {
    const shown = {};
    if (body.generate_password || typeof body.password === 'string') {
      const password = body.generate_password ? randomCode(3, 4) : body.password;
      if (password.length < 10 || password.length > 72) throw fail('Password must be between 10 and 72 characters.', 'invalid_input');
      body.password_hash = await bcryptHash(password);
      shown.password = password;
    }
    delete body.password;
    delete body.generate_password;
    return shown.password ? shown : null;
  }

  async function accessCode(body) {
    let code = typeof body.access_code === 'string' ? body.access_code.trim().toUpperCase() : '';
    if (body.generate_access_code || !code) code = randomCode(3, 4);
    if (!/^[!-~]{8,60}$/.test(code)) throw fail('An access code is 8 to 60 letters, digits or symbols, without spaces.', 'invalid_input');
    return { code, hash: await bcryptHash(code) };
  }

  // One Principal Hub action, answered in the new shape from the old backend.
  const handlers = {
    async session(token) {
      const s = await rpc('session', token);
      let expires = null;
      try { expires = Number(sessionStorage.getItem(EXPIRES_KEY)) || null; } catch {}
      return { ...s, expires_at: expires };
    },
    async logout(token) { try { sessionStorage.removeItem(EXPIRES_KEY); } catch {} return rpc('logout', token); },
    async 'step-up'(token, body) { return rpc('step-up', token, body); },

    async lookups(token) {
      const [classes, teachers, settings] = await Promise.all([rpc('class-names', token), optional('teachers-list', token), optional('settings-get', token)]);
      const list = (teachers?.teachers || []).map(teacherRow);
      const subjects = [...new Set(list.flatMap(t => t.subjects || []))].sort();
      return { classes: classes.classes || [], subjects, teachers: list.map(t => ({ id: t.id, full_name: t.full_name, teacher_code: '', subjects: t.subjects, classes: t.classes, status: t.status })),
        years: [], school: settings?.school || {} };
    },

    async dashboard(token) {
      const d = await rpc('dashboard', token);
      const day = d.today?.date || todayLocal();
      const [ov, rf] = await Promise.all([optional('attendance-overview', token, { from: day, to: day }), optional('rfid-overview', token)]);
      const c = d.counts || {};
      const devices = rf?.devices || [];
      const scans = rf?.scans || [];
      const hours = {};
      scans.filter(s => s.result === 'present_marked').forEach(s => {
        const h = new Date(s.scanned_at).getHours();
        hours[h] ||= { hour: h, taps: 0, late: 0 };
        hours[h].taps++;
        if (s.is_late) hours[h].late++;
      });
      return {
        counts: { students: c.students, archived_students: 0, teachers: (c.teachers || 0) + (c.teachers_inactive || 0), teachers_active: c.teachers || 0, teachers_suspended: 0,
          parents: c.parents, classes: c.classes, upcoming_exams: 0, pending_requests: 0, live_announcements: c.live_announcements,
          devices: devices.length, devices_online: devices.filter(v => v.online).length },
        today: { ...d.today, students: c.students, rate: c.students ? Math.round((1000 * (d.today?.present || 0)) / c.students) / 10 : null },
        alerts: (d.alerts || []).map(a => ({ ...a, view: VIEW[a.view] || a.view })),
        hourly: Object.values(hours).sort((a, b) => a.hour - b.hour),
        week: (d.week || []).map(w => ({ date: w.date, present: w.present, late: 0, absent: w.absent, leave: 0 })),
        weeks: [], subjects: [], exams: [],
        by_class: (ov?.by_class || []).map(x => ({ class_name: x.class_name, students: x.students, present: x.present, late: x.late, absent: x.absent, leave: x.leave })),
        activity: d.activity || [], scans: (d.scans || []), devices, announcements: d.announcements || [],
      };
    },

    // ----------------------------------------------------------- teachers
    async 'teachers-list'(token, body) {
      const { teachers } = await rpc('teachers-list', token);
      const s = (body.search || '').toLowerCase();
      return { teachers: teachers.map(teacherRow).filter(t =>
        (!s || [t.full_name, t.login_code, t.phone, t.email].some(v => String(v || '').toLowerCase().includes(s)))
        && (!body.status || t.status === body.status)
        && (!body.subject || (t.subjects || []).includes(body.subject))
        && (!body.class_name || (t.classes || []).includes(body.class_name))) };
    },
    async 'teacher-get'(token, body) {
      const { teachers } = await rpc('teachers-list', token);
      const t = teachers.find(x => x.id === body.id);
      if (!t) throw fail('Teacher not found.', 'not_found');
      const [students, audit] = await Promise.all([optional('students-list', token, {}), optional('audit-log', token, { search: t.full_name })]);
      return {
        teacher: teacherRow(t),
        students: (students?.students || []).filter(s => (t.classes || []).includes(s.class_name)),
        periods: [], sign_ins: [], days_signed_in: null,
        activity: { attendance_marked_30d: null, assignments_30d: null, marks_30d: null, assignments_total: t.assignments, marks_total: t.marks },
        recent_assignments: [],
        history: (audit?.entries || []).filter(e => e.target_type === 'teacher' && e.target_id === t.id),
      };
    },
    async 'teacher-save'(token, body) {
      const payload = { full_name: body.full_name, email: body.email, phone: body.phone, subjects: body.subjects, classes: body.classes };
      if (body.id) return rpc('teacher-save', token, { ...payload, id: body.id });
      const login = (body.login_code || randomCode(2, 4, 'TL')).trim().toUpperCase();
      const access = await accessCode(body);
      const r = await rpc('teacher-save', token, { ...payload, login_code: login, access_code: access.code, access_code_hash: access.hash });
      return { ...r, credentials: { login_code: r.login_code || login, access_code: access.code } };
    },
    async 'teacher-credentials'(token, body) {
      const access = await accessCode(body);
      const r = await rpc('teacher-reset-code', token, { id: body.id, access_code: access.code, access_code_hash: access.hash });
      return { ...r, credentials: { login_code: r.login_code, access_code: access.code } };
    },
    async 'teacher-status'(token, body) {
      if (body.status === 'suspended') throw needsUpdate('Suspending a teacher (use Deactivate for now)');
      await rpc('teacher-active', token, { id: body.id, active: body.status === 'active' });
      return { ok: true };
    },

    // ----------------------------------------------------------- students
    async 'students-list'(token, body) {
      if (body.status === 'archived') return { students: [] };
      const r = await rpc('students-list', token, { search: body.search || '', class_name: body.class_name || '' });
      return { students: r.students.map(s => ({ ...s, parent_access: true })) };
    },
    async 'student-get'(token, body) {
      const [g, p] = await Promise.all([rpc('student-get', token, { id: body.id }), optional('student-profile', token, { id: body.id })]);
      return { student: g.student, account: null, parent_access: true, cards: g.cards || [], parents: g.parents || [], attendance: g.attendance || [], summary: g.summary || {},
        marks: p?.marks || [], assignments: p?.assignments || [], parent_visits: p?.parent_requests || { total: 0, last_30_days: 0 }, corrections: [], history: [] };
    },
    async 'student-save'(token, body) {
      const shown = await prepareStudentPassword(body);
      const r = await rpc('student-save', token, body);
      return shown ? { ...r, credentials: shown } : r;
    },
    async 'student-password'(token, body) {
      const shown = await prepareStudentPassword(body);
      const r = await rpc('student-password', token, { id: body.id, password_hash: body.password_hash });
      return { ...r, credentials: shown };
    },
    async 'card-replace'(token, body) { return rpc('card-assign', token, { student_id: body.student_id, card_uid: body.card_uid }); },

    // ------------------------------------------------- attendance and RFID
    async 'attendance-live'(token, body) {
      const [rec, rf] = await Promise.all([rpc('attendance-records', token, { date: todayLocal() }), rpc('rfid-overview', token)]);
      const t = { students: rec.records.length, present: 0, late: 0, absent: 0, leave: 0, rfid: 0 };
      rec.records.forEach(r => {
        if (r.status === 'Present') { t.present++; if (r.is_late) t.late++; }
        if (r.status === 'Absent') t.absent++;
        if (r.status === 'Leave') t.leave++;
        if (r.source === 'rfid') t.rfid++;
      });
      const since = Number(body.since_id) || 0;
      return { today: t, devices: rf.devices || [], taps: (rf.scans || []).filter(s => Number(s.id) > since).map(s => ({ ...s, student_code: null })) };
    },
    async 'attendance-student'(token, body) {
      const g = await rpc('student-get', token, { id: body.id });
      return { student: g.student, records: (g.attendance || []).filter(r => within(r.attendance_date, body.from, body.to)), taps: [], corrections: [] };
    },
    async 'attendance-corrections'(token, body) {
      const r = await rpc('audit-log', token, { search: body.search || 'attendance.' });
      return { corrections: r.entries.filter(e => /^attendance\.(correct|delete)$/.test(e.action)).map(e => {
        const [code, date] = String(e.target_id || '').split(':');
        return { id: e.id, created_at: e.created_at, attendance_date: date, student_code: code, student_name: '', class_name: '',
          before: e.details?.before || null, after: e.action === 'attendance.delete' ? null : e.details?.after || null, reason: e.details?.reason || '', actor_name: e.actor_name };
      }) };
    },
    async 'rfid-overview'(token) {
      const [rf, students] = await Promise.all([rpc('rfid-overview', token), optional('students-list', token, {})]);
      const scans = rf.scans || [];
      return {
        devices: (rf.devices || []).map(v => ({ ...v, taps_today: scans.filter(s => s.device_id === v.device_id).length })),
        cards: (rf.cards || []).map(c => ({ ...c, archived: false })),
        unknown: rf.unknown || [],
        repeats: scans.filter(s => s.result === 'already_marked'),
        errors: scans.filter(s => s.result === 'unregistered_card' || s.result === 'student_unavailable'),
        without_card: (students?.students || []).filter(s => !s.card_uid),
        duplicates: rf.duplicates || [],
      };
    },

    // ------------------------------------------------------------ parents
    async 'parents-list'(token, body) {
      const [p, settings] = await Promise.all([rpc('parents-list', token, { search: body.search || '' }), optional('settings-get', token)]);
      return { parents: p.parents.map(x => ({ ...x, children: (x.children || []).map(ch => ({ ...ch, access: true })) })), blocked: [], portal: settings?.portal || {} };
    },

    // ------------------------------------------------------ announcements
    async 'announcements-list'(token) {
      const r = await rpc('announcements-list', token);
      return { announcements: r.announcements.map(a => ({ ...a, state: state(a), students: null })), history: [], devices: [] };
    },
    async 'announcement-save'(token, body) {
      if (body.target === 'students') throw needsUpdate('Announcements to chosen students (send a notice from Notifications instead)');
      const classes = body.target === 'classes' ? (body.class_names || []) : [];
      if (body.target === 'classes' && classes.length !== 1) throw fail('On the current server an announcement goes to everyone or to one class at a time.', 'invalid_input');
      const r = await rpc('announcement-save', token, { id: body.id || '', title: body.title, body: body.body, audience: body.audience, class_name: classes[0] || '',
        pinned: body.pinned, published: body.published, publish_at: body.publish_at, expires_at: body.expires_at });
      return { ...r, push_result: body.push && body.published ? { skipped: 'It is shown in the portals; phone notifications arrive with the server update.' } : undefined };
    },
    async 'announcement-withdraw'(token, body) {
      const { announcements } = await rpc('announcements-list', token);
      const a = announcements.find(x => String(x.id) === String(body.id));
      if (!a) throw fail('Announcement not found.', 'not_found');
      return rpc('announcement-save', token, { id: a.id, title: a.title, body: a.body, audience: a.audience, class_name: a.class_name || '', pinned: a.pinned,
        published: false, publish_at: a.publish_at, expires_at: a.expires_at });
    },
    async 'notifications-overview'(token) {
      const h = await rpc('notify-history', token);
      return { configured: false, legacy: true, devices: h.devices || [], prefs: {}, totals: { sent_30d: null, delivery_rate: null, scheduled: 0 },
        history: (h.history || []).map(n => ({ ...n, status: n.status || 'posted' })) };
    },
    async 'notify-send'(token, body) {
      const audience = body.audience || [];
      const who = audience.length === 1 ? audience[0] : 'all';
      let target = 'ALL';
      if (body.target === 'classes') {
        if ((body.class_names || []).length !== 1) throw fail('On the current server a notice goes to everyone, one class or chosen students.', 'invalid_input');
        target = 'CLASS:' + body.class_names[0];
      }
      if (body.target === 'students') target = 'STUDENTS';
      const r = await rpc('notify-send', token, { title: body.title, message: body.message, audience: who, target, student_ids: body.student_ids || [] });
      return { ...r, push_result: { skipped: 'Posted in the portals. Phone notifications arrive with the server update.' } };
    },

    // ------------------------------------------------------------ reports
    async report(token, body) {
      const kinds = { attendance_register: 'attendance', attendance_daily: 'attendance', attendance_classes: 'class_attendance', attendance_months: 'monthly',
        school_activity: 'activity', students: 'students', teachers: 'teachers', parents: 'parents' };
      if (body.kind === 'attendance_days') {
        const ov = await rpc('attendance-overview', token, { from: body.from, to: body.to, class_name: body.class_name || '' });
        const rows = ov.by_day.map(d => ({ date: d.date, present: d.present, late: d.late, absent: d.absent, leave: d.leave,
          attendance_rate: d.present + d.absent + d.leave ? Math.round((1000 * d.present) / (d.present + d.absent + d.leave)) / 10 : null }));
        return { rows, columns: ['date', 'present', 'late', 'absent', 'leave', 'attendance_rate'], from: body.from, to: body.to };
      }
      const kind = kinds[body.kind];
      if (!kind) throw needsUpdate('This report');
      const from = body.kind === 'attendance_daily' ? body.to : body.from;
      const r = await rpc('report', token, { kind, from, to: body.to });
      const rows = body.class_name && r.columns.includes('class_name') ? r.rows.filter(x => x.class_name === body.class_name) : r.rows;
      return { rows, columns: r.columns, from, to: body.to };
    },

    // ----------------------------------------------------------- settings
    async 'settings-save'(token, body) {
      if (body.key === 'notifications') throw needsUpdate('Notification switches');
      return rpc('settings-save', token, body);
    },

    // -------------------------------------------------------------- audit
    async 'audit-log'(token, body) {
      const r = await rpc('audit-log', token, { search: body.search || '' });
      const entries = r.entries.filter(e => (!body.area || e.action.startsWith(body.area + '.'))
        && within(String(e.created_at).slice(0, 10), body.from, body.to));
      const counts = {};
      r.entries.forEach(e => { const a = e.action.split('.')[0]; counts[a] = (counts[a] || 0) + 1; });
      const offset = Number(body.offset) || 0, limit = Number(body.limit) || 100;
      return { total: entries.length, limit, offset, entries: entries.slice(offset, offset + limit),
        areas: Object.entries(counts).sort().map(([area, n]) => ({ area, entries: n })) };
    },
  };

  // Actions that exist only in the updated server.
  const MISSING = {
    'student-archive': 'Archiving students', 'student-restore': 'Restoring students', 'students-bulk': 'Bulk changes to students',
    'parent-access': 'Pausing parent access', 'parent-messages': 'Parent requests', 'parent-message-update': 'Parent requests',
    academics: 'Performance analytics', 'marks-list': 'The marks register', 'mark-save': 'Editing marks', 'mark-delete': 'Deleting marks',
    'subjects-list': 'Subjects', 'subject-save': 'Subjects', 'subject-delete': 'Subjects', 'years-list': 'Academic years', 'year-save': 'Academic years', 'year-delete': 'Academic years',
    'exams-list': 'Examinations', 'exam-save': 'Examinations', 'exam-status': 'Examinations', 'exam-delete': 'Examinations', 'exam-results': 'Examination results',
    'exam-marks-save': 'Examination results', 'exam-results-publish': 'Publishing results',
    'timetable-list': 'Timetable management', 'timetable-save': 'Timetable management', 'timetable-delete': 'Timetable management', 'timetable-publish': 'Timetable management',
  };

  window.PHLegacy = {
    setBase(url) { base = url; },
    // All three codes; the Admin Hub checks them one after another, but the
    // principal only ever sees one message for any wrong code.
    async login({ school_code, login_code, secret_code }) {
      const wrong = 'The sign-in details are not correct. Check all three codes and try again.';
      try {
        const a = await rpc('auth-school', null, { school_code });
        const b = await rpc('auth-login', null, { challenge: a.challenge, login_code });
        const c = await rpc('auth-secret', null, { challenge: b.challenge, secret_code });
        try { sessionStorage.setItem(EXPIRES_KEY, String(c.expires_at || '')); } catch {}
        return c;
      } catch (error) {
        if (['invalid_code', 'challenge_expired', 'invalid_input'].includes(error.code)) throw fail(wrong, 'invalid_credentials', 401);
        throw error;
      }
    },
    async call(action, body, token) {
      if (MISSING[action]) throw needsUpdate(MISSING[action]);
      const copy = JSON.parse(JSON.stringify(body || {}));
      if (handlers[action]) return handlers[action](token, copy);
      return rpc(action, token, copy);
    },
  };
})();

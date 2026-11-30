// NEXORA Teacher Portal: two-stage attendance (Full Day / Half Day).
//
//   #daystatus   live counts and per-student status for a day, refreshed every
//                15 seconds, plus the attendance time-window settings
//   #attreports  daily records over a date range: filter by class and status,
//                export as CSV
//
// The rules themselves run in the database and the server
// (db/migrations/20261130120000_two_stage_attendance.sql, server/src/attendance.js),
// so attendance moves on whether or not this page is open. This page only reads.
//
// teacher.html calls NexoraDayAttendance.studentsChanged(allStudents) whenever
// the roster loads, and NexoraDayAttendance.show(view) when a view opens.
(function () {
  const POLL_MS = 15000;
  const SETUP_HINT = 'Two-stage attendance is not set up on the server yet. Apply db/migrations/20261130120000_two_stage_attendance.sql (cd server && npm run db:migrate) and update the server.';
  const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];
  const CATEGORY_ORDER = ['pending', 'half_day', 'full_day', 'present', 'leave', 'absent', 'not_tapped'];

  let students = [];
  let settings = null;
  let pollTimer = null;
  let loading = false;
  let activeView = null;
  let reportRows = [];

  const $ = id => document.getElementById(id);
  const A = () => window.NexoraAttendance;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function setMessage(id, text, tone) {
    const box = $(id);
    if (!box) return;
    box.textContent = text || '';
    box.dataset.tone = tone === 'error' || tone === 'success' ? tone : '';
  }

  const hhmm = value => String(value || '').slice(0, 5);
  const isMissingSetup = error => Boolean(error) && (error.code === '42703' || error.code === '42P01' || /does not exist|schema cache/i.test(error.message || ''));
  const twoStageReady = () => Boolean(settings && 'two_stage_enabled' in settings);

  function classOptions(select, allLabel) {
    const current = select.value;
    const classes = [...new Set(students.map(student => student.class_name).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    select.replaceChildren(new Option(allLabel, ''));
    classes.forEach(name => select.append(new Option(name, name)));
    if ([...select.options].some(option => option.value === current)) select.value = current;
  }

  // A student's category for the day, with no record meaning "not tapped yet"
  // until the absent cut-off has passed (the server then writes Absent rows).
  function categoryFor(record, date, closed) {
    if (record) return A().dayCategory(record, closed);
    const today = A().todayIso();
    const pastCutoff = date < today || (date === today && settings && A().clockTime() >= hhmm(settings.absent_at));
    return pastCutoff ? 'absent' : 'not_tapped';
  }

  function labelFor(category) {
    if (category === 'not_tapped') return 'Not tapped yet';
    if (A().DAY_LABELS[category]) return A().DAY_LABELS[category];
    return category === 'present' ? 'Present' : category === 'leave' ? 'Leave' : 'Absent';
  }

  function toneFor(category) {
    return { full_day: 'ok', present: 'ok', half_day: 'warn', leave: 'warn', pending: 'accent', absent: 'bad' }[category] || 'muted';
  }

  async function loadSettings() {
    const { data, error } = await nexoraClient.from('attendance_settings').select('*').maybeSingle();
    if (error) throw error;
    settings = data || null;
    return settings;
  }

  // ---------------------------------------------------------------------------
  // Live day status
  // ---------------------------------------------------------------------------
  async function refreshLive() {
    if (loading || !$('teacherDayStatus') || typeof nexoraClient === 'undefined' || !nexoraClient) return false;
    loading = true;
    try {
      await loadSettings();
      if (!twoStageReady()) {
        setMessage('dayStatusMessage', SETUP_HINT, 'error');
        stopPolling();
        return false;
      }
      renderSettings();
      const date = $('dayStatusDate').value || A().todayIso();
      const className = $('dayStatusClass').value;
      const list = students.filter(student => !className || student.class_name === className);
      const codes = list.map(student => student.student_code).filter(Boolean);
      let records = [];
      if (codes.length) {
        let request = nexoraClient.from('attendance_records').select('*').eq('attendance_date', date);
        if (className) request = request.in('student_code', codes);
        const { data, error } = await request.limit(5000);
        if (error) throw error;
        records = data || [];
      }
      renderLive(list, records, date);
      $('dayStatusUpdated').textContent = 'Updated ' + A().formatTime(new Date());
      return true;
    } catch (error) {
      console.error('Day status failed to load:', error);
      setMessage('dayStatusMessage', isMissingSetup(error) ? SETUP_HINT : 'Could not load attendance: ' + (error.message || 'unknown error'), 'error');
      return false;
    } finally {
      loading = false;
    }
  }

  function renderLive(list, records, date) {
    const closed = A().windowClosed(date, settings.afternoon_end);
    const byCode = new Map(records.map(record => [record.student_code, record]));
    const rows = list.map(student => {
      const record = byCode.get(student.student_code) || null;
      return { student, record, category: categoryFor(record, date, closed) };
    });
    const count = category => rows.filter(row => row.category === category).length;
    const full = count('full_day') + count('present');
    const leave = count('leave');
    const notTapped = count('not_tapped');

    $('dayKpiFull').textContent = String(full);
    $('dayKpiHalf').textContent = String(count('half_day'));
    $('dayKpiPending').textContent = String(count('pending'));
    $('dayKpiAbsent').textContent = String(count('absent'));
    $('dayKpiFullNote').textContent = 'of ' + rows.length + (rows.length === 1 ? ' student' : ' students');
    $('dayKpiPendingNote').textContent = closed ? 'Afternoon window closed' : 'Tap ' + hhmm(settings.afternoon_start) + '–' + hhmm(settings.afternoon_end) + ' for full day';
    $('dayKpiAbsentNote').textContent = [
      notTapped ? notTapped + ' not tapped yet' : '',
      leave ? leave + ' on leave' : ''
    ].filter(Boolean).join(' · ') || (date === A().todayIso() && notTapped === 0 ? 'Marked at ' + hhmm(settings.absent_at) : 'No morning tap');

    const filter = $('dayStatusFilter').value;
    const query = ($('dayStatusSearch').value || '').trim().toLowerCase();
    const shown = rows
      .filter(row => !filter || row.category === filter || (filter === 'full_day' && row.category === 'present') || (filter === 'absent' && row.category === 'not_tapped'))
      .filter(row => !query || (row.student.student_name + ' ' + row.student.student_code).toLowerCase().includes(query))
      .sort((a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category)
        || String(a.student.class_name || '').localeCompare(String(b.student.class_name || ''))
        || String(a.student.student_name || '').localeCompare(String(b.student.student_name || '')));

    const box = $('dayStatusList');
    box.replaceChildren();
    if (!shown.length) {
      box.append(node('p', 'empty', rows.length ? 'No students match.' : 'No students yet.'));
    }
    for (const { student, record, category } of shown) {
      const row = node('div', 'student-row');
      const main = node('div', 'row-main');
      main.append(node('div', 'row-title', student.student_name));
      const times = [];
      if (record?.scanned_at && record.status === 'Present') times.push('Morning ' + A().formatTime(record.scanned_at) + (A().isLate(record) ? ' (late)' : ''));
      if (record?.afternoon_scanned_at) times.push('Afternoon ' + A().formatTime(record.afternoon_scanned_at));
      if (record && !record.scanned_at && record.source !== 'auto') times.push('Marked by teacher');
      main.append(node('span', 'row-meta', [student.class_name, student.student_code, ...times].filter(Boolean).join(' · ')));
      const side = node('div', 'row-side');
      side.append(node('span', 'badge tone-' + toneFor(category), labelFor(category)));
      row.append(main, side);
      box.append(row);
    }
    setMessage('dayStatusMessage', closed || date !== A().todayIso()
      ? 'Morning ' + hhmm(settings.morning_start) + '–' + hhmm(settings.morning_end) + ' · afternoon ' + hhmm(settings.afternoon_start) + '–' + hhmm(settings.afternoon_end) + ' · absent at ' + hhmm(settings.absent_at) + ' (IST)'
      : 'Live. Students who tapped this morning become Full Day Present when they tap again between ' + hhmm(settings.afternoon_start) + ' and ' + hhmm(settings.afternoon_end) + '.');
    if (!settings.two_stage_enabled) setMessage('dayStatusMessage', 'Two-stage attendance is off: one tap marks the whole day present. Turn it on under Settings.', 'error');
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  function renderSettings() {
    const form = $('dayStatusSettings');
    if (!form || form.contains(document.activeElement) || form.dataset.dirty === '1') return;
    $('daySetTwoStage').checked = Boolean(settings.two_stage_enabled);
    $('daySetMorningStart').value = hhmm(settings.morning_start);
    $('daySetMorningEnd').value = hhmm(settings.morning_end);
    $('daySetAfternoonStart').value = hhmm(settings.afternoon_start);
    $('daySetAfternoonEnd').value = hhmm(settings.afternoon_end);
    $('daySetAbsentAt').value = hhmm(settings.absent_at);
    const days = new Set((settings.school_days || []).map(Number));
    form.querySelectorAll('input[name="daySetSchoolDay"]').forEach(box => { box.checked = days.has(Number(box.value)); });
  }

  async function saveSettings(event) {
    event.preventDefault();
    const form = $('dayStatusSettings');
    const values = {
      morning_start: $('daySetMorningStart').value,
      morning_end: $('daySetMorningEnd').value,
      afternoon_start: $('daySetAfternoonStart').value,
      afternoon_end: $('daySetAfternoonEnd').value,
      absent_at: $('daySetAbsentAt').value
    };
    if (Object.values(values).some(value => !/^\d{2}:\d{2}$/.test(value))) return setMessage('daySettingsMessage', 'Fill in every time.', 'error');
    if (!(values.morning_start < values.morning_end)) return setMessage('daySettingsMessage', 'The morning window must end after it starts.', 'error');
    if (values.morning_end > values.afternoon_start) return setMessage('daySettingsMessage', 'The afternoon window must start after the morning window ends.', 'error');
    if (values.afternoon_start > values.afternoon_end) return setMessage('daySettingsMessage', 'The afternoon deadline must be after its start.', 'error');
    if (values.absent_at < values.morning_end) return setMessage('daySettingsMessage', 'Absent marking must be after the morning window ends.', 'error');
    const schoolDays = [...form.querySelectorAll('input[name="daySetSchoolDay"]:checked')].map(box => Number(box.value));

    const button = $('daySettingsSave');
    button.disabled = true;
    const { data, error } = await nexoraClient.from('attendance_settings')
      .update({
        ...values,
        school_days: schoolDays,
        two_stage_enabled: $('daySetTwoStage').checked,
        updated_at: new Date().toISOString(),
        updated_by: window.NEXORA_TEACHER_USER_ID || null
      })
      .eq('id', true).select('*');
    button.disabled = false;
    if (error || !data?.length) {
      return setMessage('daySettingsMessage', 'Could not save. ' + (error?.message || 'Only an authorised teacher can change attendance settings.'), 'error');
    }
    form.dataset.dirty = '';
    settings = data[0];
    setMessage('daySettingsMessage', 'Saved. New taps use these times; records already finalised are not changed.', 'success');
    refreshLive();
  }

  // ---------------------------------------------------------------------------
  // Reports
  // ---------------------------------------------------------------------------
  async function loadReport() {
    const from = $('reportFrom').value;
    const to = $('reportTo').value;
    const className = $('reportClass').value;
    const filter = $('reportStatus').value;
    if (!from || !to || from > to) return setMessage('reportMessage', 'Choose a valid date range.', 'error');
    const list = students.filter(student => !className || student.class_name === className);
    const byCode = new Map(list.map(student => [student.student_code, student]));
    const codes = [...byCode.keys()].filter(Boolean);
    if (!codes.length) { reportRows = []; renderReport(); return setMessage('reportMessage', 'No students in this class.'); }

    setMessage('reportMessage', 'Loading…');
    $('reportLoad').disabled = true;
    try {
      if (!settings) await loadSettings().catch(() => null);
      let request = nexoraClient.from('attendance_records').select('*').gte('attendance_date', from).lte('attendance_date', to);
      if (className) request = request.in('student_code', codes);
      const { data, error } = await request.order('attendance_date', { ascending: false }).limit(10000);
      if (error) throw error;
      reportRows = (data || []).map(record => {
        const closed = A().windowClosed(record.attendance_date, settings?.afternoon_end);
        const category = A().dayCategory(record, closed);
        return { record, student: byCode.get(record.student_code), category, label: labelFor(category) };
      }).filter(row => row.student && (!filter || row.category === filter))
        .sort((a, b) => b.record.attendance_date.localeCompare(a.record.attendance_date)
          || String(a.student?.class_name || '').localeCompare(String(b.student?.class_name || ''))
          || String(a.student?.student_name || '').localeCompare(String(b.student?.student_name || '')));
      renderReport();
      const truncated = (data || []).length >= 10000 ? ' Showing the first 10,000 records: narrow the dates.' : '';
      setMessage('reportMessage', reportRows.length + (reportRows.length === 1 ? ' record.' : ' records.') + truncated, truncated ? 'error' : '');
    } catch (error) {
      reportRows = [];
      renderReport();
      setMessage('reportMessage', 'Could not load the report: ' + (error.message || 'unknown error'), 'error');
    } finally {
      $('reportLoad').disabled = false;
    }
  }

  function reportCells(row) {
    const { record, student } = row;
    const present = record.status === 'Present';
    return [
      record.attendance_date,
      student?.student_name || '',
      record.student_code,
      student?.class_name || '',
      present && record.scanned_at ? A().formatTime(record.scanned_at) : '',
      record.afternoon_scanned_at ? A().formatTime(record.afternoon_scanned_at) : '',
      row.label,
      record.source === 'rfid' ? 'RFID' : record.source === 'auto' ? 'Automatic' : 'Teacher'
    ];
  }

  function renderReport() {
    const box = $('reportTableBody');
    box.replaceChildren();
    const counts = {};
    reportRows.forEach(row => { counts[row.category] = (counts[row.category] || 0) + 1; });
    $('reportSummary').textContent = reportRows.length
      ? [['full_day', 'full day'], ['present', 'present'], ['half_day', 'half day'], ['pending', 'pending'], ['absent', 'absent'], ['leave', 'leave']]
        .filter(([key]) => counts[key]).map(([key, text]) => counts[key] + ' ' + text).join(' · ')
      : '';
    $('reportExport').disabled = !reportRows.length;
    if (!reportRows.length) {
      const tr = node('tr');
      const td = node('td', 'empty', 'No records. Choose dates and press Show.');
      td.colSpan = 8;
      tr.append(td);
      box.append(tr);
      return;
    }
    // Rendering is capped; the export always has every row.
    for (const row of reportRows.slice(0, 1500)) {
      const tr = node('tr');
      reportCells(row).forEach((value, index) => {
        const td = node('td', index === 2 || index === 0 ? 'mono' : '', value);
        if (index === 6) { td.textContent = ''; td.append(node('span', 'badge tone-' + toneFor(row.category), value)); }
        tr.append(td);
      });
      box.append(tr);
    }
  }

  function exportReport() {
    if (!reportRows.length) return;
    const header = ['Date', 'Student name', 'Student ID', 'Class', 'Morning tap', 'Afternoon tap', 'Final status', 'Recorded by'];
    const escape = value => {
      let text = String(value ?? '');
      // Keep spreadsheet apps from running a name as a formula.
      if (/^[=+\-@]/.test(text)) text = "'" + text;
      return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    };
    const lines = [header, ...reportRows.map(reportCells)].map(cells => cells.map(escape).join(','));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'nexora-attendance-' + $('reportFrom').value + '-to-' + $('reportTo').value + ($('reportClass').value ? '-' + $('reportClass').value.replace(/[^A-Za-z0-9]+/g, '-') : '') + '.csv';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => { if (!document.hidden && activeView === 'daystatus') refreshLive(); }, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  let wired = false;
  function wire() {
    if (wired || !$('teacherDayStatus')) return;
    wired = true;
    $('dayStatusDate').value = A().todayIso();
    $('reportTo').value = A().todayIso();
    const monthStart = A().todayIso().slice(0, 8) + '01';
    $('reportFrom').value = monthStart;
    $('dayStatusRefresh').addEventListener('click', () => refreshLive());
    ['dayStatusDate', 'dayStatusClass', 'dayStatusFilter'].forEach(id => $(id).addEventListener('change', () => refreshLive()));
    $('dayStatusSearch').addEventListener('input', () => refreshLive());
    const form = $('dayStatusSettings');
    form.addEventListener('input', () => { form.dataset.dirty = '1'; });
    form.addEventListener('submit', saveSettings);
    $('reportForm').addEventListener('submit', event => { event.preventDefault(); loadReport(); });
    $('reportExport').addEventListener('click', exportReport);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && activeView === 'daystatus') refreshLive(); });
  }

  window.NexoraDayAttendance = Object.freeze({
    studentsChanged(list) {
      students = Array.isArray(list) ? list : [];
      wire();
      if (!$('teacherDayStatus')) return;
      classOptions($('dayStatusClass'), 'All classes');
      classOptions($('reportClass'), 'All classes');
      if (activeView === 'daystatus') refreshLive();
      if (activeView === 'attreports' && !reportRows.length) loadReport();
    },
    show(view) {
      activeView = view;
      wire();
      if (view === 'daystatus') {
        refreshLive().then(ok => { if (ok) startPolling(); });
      } else {
        stopPolling();
      }
      if (view === 'attreports' && !reportRows.length) loadReport();
    },
    refresh: refreshLive
  });
})();

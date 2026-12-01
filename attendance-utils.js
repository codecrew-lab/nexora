// NEXORA shared attendance helpers, used by the student, parent and teacher portals.
// Keep attendance display rules here so every portal shows the same thing.
(function () {
  const TIME_ZONE = 'Asia/Kolkata';
  // Rows saved before the RFID v2 migration have no is_late flag. The previous
  // rule was "late from 09:31 IST"; v2 rows carry the server's decision instead.
  const LEGACY_LATE_FROM = '09:31';

  const clockFormat = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const dateFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  });

  function toDate(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  // True when the record was created by an RFID tap.
  function isRfid(record) {
    if (!record) return false;
    if (record.source) return record.source === 'rfid';
    // Before v2 the reader inserted rows with marked_by = null.
    return record.marked_by == null && record.status === 'Present' && Boolean(record.created_at);
  }

  // When the student actually tapped (offline taps are synced later), else when saved.
  function entryTime(record) {
    return toDate(record?.scanned_at) || toDate(record?.created_at);
  }

  function formatTime(value) {
    const date = toDate(value);
    if (!date) return '';
    return date.toLocaleTimeString('en-IN', {
      timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: true
    });
  }

  function isLate(record) {
    if (!isRfid(record)) return false;
    if (typeof record.is_late === 'boolean' && record.source) return record.is_late;
    const date = entryTime(record);
    return date ? clockFormat.format(date) >= LEGACY_LATE_FROM : false;
  }

  // One-line description shown under an attendance row.
  function timeDetails(record) {
    const date = entryTime(record);
    if (!date) return '';
    if (isRfid(record) && record.status === 'Present') {
      return 'RFID entry: ' + formatTime(date) + (isLate(record) ? ' · Late' : ' · On time');
    }
    return 'Recorded: ' + formatTime(date);
  }

  // Today's date in IST as YYYY-MM-DD (input[type=date] format).
  function todayIso() {
    return dateFormat.format(new Date());
  }

  // Full Day / Half Day: a student who tapped in the morning and taps again
  // inside the afternoon window (IST, both minutes included, so 13:10:59 counts
  // for a 13:10 end) has a full day. Worked out from the tap log. Teachers set
  // the window in attendance_settings; 13:00-13:10 until it has been loaded.
  const afternoon = { from: '13:00', to: '13:10' };
  const HHMM = /^([01]\d|2[0-3]):[0-5]\d/;

  // Accepts 'HH:MM' or 'HH:MM:SS' (as the database returns). Ignores bad values.
  function setAfternoonWindow(from, to) {
    if (!HHMM.test(from || '') || !HHMM.test(to || '')) return false;
    const start = from.slice(0, 5), end = to.slice(0, 5);
    if (end < start) return false;
    afternoon.from = start;
    afternoon.to = end;
    return true;
  }

  function afternoonWindow() {
    return { from: afternoon.from, to: afternoon.to };
  }

  function isAfternoonTap(value) {
    const date = toDate(value);
    if (!date) return false;
    const minute = clockFormat.format(date);
    return minute >= afternoon.from && minute <= afternoon.to;
  }

  // Student ids (as strings) with a Full Day: a tap before the window AND a
  // tap inside it. taps: [{ student_id, scanned_at }] for one date.
  function fullDayStudentIds(taps) {
    const morning = new Set(), inWindow = new Set();
    (taps || []).forEach(tap => {
      const date = toDate(tap.scanned_at);
      if (!date || tap.student_id == null) return;
      const id = String(tap.student_id);
      if (clockFormat.format(date) < afternoon.from) morning.add(id);
      else if (isAfternoonTap(date)) inWindow.add(id);
    });
    return new Set([...inWindow].filter(id => morning.has(id)));
  }

  // 'Full Day', 'Half Day', 'Waiting for afternoon tap', or '' when it does not
  // apply (no record, or not Present). A teacher's choice (record.day_part,
  // 'full' / 'half') always wins over the taps; a teacher-marked Present
  // without one is a full day.
  function dayLabel(record, hasAfternoonTap, attendanceDate) {
    if (!record || record.status !== 'Present') return '';
    if (record.day_part === 'full') return 'Full Day';
    if (record.day_part === 'half') return 'Half Day';
    if (!isRfid(record)) return 'Full Day';
    if (hasAfternoonTap) return 'Full Day';
    const windowStillOpen = attendanceDate === todayIso() && clockFormat.format(new Date()) <= afternoon.to;
    return windowStillOpen ? 'Waiting for afternoon tap' : 'Half Day';
  }

  window.NexoraAttendance = Object.freeze({
    TIME_ZONE, isRfid, isLate, entryTime, formatTime, timeDetails, todayIso,
    isAfternoonTap, fullDayStudentIds, dayLabel, setAfternoonWindow, afternoonWindow
  });
})();

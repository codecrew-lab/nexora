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

  // Two-stage day (db/migrations/20261130120000_two_stage_attendance.sql).
  // Present rows carry day_status: pending (morning tap only, afternoon window
  // still open), half_day or full_day. Rows from before have none: "Present".
  const DAY_LABELS = {
    full_day: 'Full Day Present',
    half_day: 'Half Day Present',
    pending: 'Half Day Present – Pending'
  };

  // 'full_day' | 'half_day' | 'pending' | 'present' | 'absent' | 'leave'.
  // `windowClosed` (optional): the afternoon window of the record's date has
  // closed, so a pending day already counts as half day even if the server's
  // minute-by-minute finalizer has not caught up yet.
  function dayCategory(record, windowClosed) {
    if (!record) return 'absent';
    if (record.status === 'Absent') return 'absent';
    if (record.status === 'Leave') return 'leave';
    if (record.status !== 'Present') return 'absent';
    if (record.day_status === 'pending') return windowClosed ? 'half_day' : 'pending';
    if (record.day_status === 'full_day' || record.day_status === 'half_day') return record.day_status;
    return 'present';
  }

  function dayLabel(record, windowClosed) {
    const category = dayCategory(record, windowClosed);
    if (DAY_LABELS[category]) return DAY_LABELS[category];
    return category === 'present' ? 'Present' : category === 'leave' ? 'Leave' : 'Absent';
  }

  // Badge colour: ok / warn / accent / bad (style.css classes tone-ok, tone-warn, ...).
  function dayTone(record, windowClosed) {
    const category = dayCategory(record, windowClosed);
    if (category === 'full_day' || category === 'present') return 'ok';
    if (category === 'absent') return 'bad';
    if (category === 'pending') return 'accent';
    return 'warn';
  }

  // One-line description shown under an attendance row.
  function timeDetails(record) {
    const date = entryTime(record);
    if (!date) return '';
    if (isRfid(record) && record.status === 'Present') {
      const afternoon = toDate(record.afternoon_scanned_at);
      return 'RFID entry: ' + formatTime(date) + (isLate(record) ? ' · Late' : ' · On time') +
        (afternoon ? ' · Afternoon tap: ' + formatTime(afternoon) : '');
    }
    if (record.source === 'auto') return 'No morning tap';
    return 'Recorded: ' + formatTime(date);
  }

  // 'HH:MM' of a moment, in school time.
  function clockTime(value) {
    const date = toDate(value) || new Date();
    return clockFormat.format(date);
  }

  // Has the afternoon verification window of `isoDate` closed? `afternoonEnd`
  // is attendance_settings.afternoon_end ('13:10' or '13:10:00'); the end
  // minute itself is still inside the window.
  function windowClosed(isoDate, afternoonEnd) {
    const today = todayIso();
    if (!isoDate || isoDate < today) return true;
    if (isoDate > today) return false;
    return clockTime() > String(afternoonEnd || '13:10').slice(0, 5);
  }

  // Today's date in IST as YYYY-MM-DD (input[type=date] format).
  function todayIso() {
    return dateFormat.format(new Date());
  }

  window.NexoraAttendance = Object.freeze({
    TIME_ZONE, isRfid, isLate, entryTime, formatTime, timeDetails, todayIso,
    DAY_LABELS, dayCategory, dayLabel, dayTone, clockTime, windowClosed
  });
})();

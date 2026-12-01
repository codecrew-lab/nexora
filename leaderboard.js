// NEXORA monthly attendance leaderboard, shared by the teacher and student portals.
// The scores come from public.attendance_leaderboard() (db/migrations/20261201130000).
(function () {
  const monthName = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  function monthLabel(month) {
    return /^\d{4}-\d{2}$/.test(month || '') ? monthName.format(new Date(month + '-01T00:00:00Z')) : '';
  }

  function score(value) {
    const n = Number(value) || 0;
    return Number.isInteger(n) ? String(n) : n.toFixed(1);
  }

  function emptyNote(text) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = text;
    return p;
  }

  // Loads one month. Returns { ok, enabled, month, through, rows } or { ok: false, missing, error }.
  async function load({ month, className } = {}) {
    if (typeof nexoraClient === 'undefined' || !nexoraClient) return { ok: false, error: { message: 'Not signed in.' } };
    const args = {};
    if (month) args.p_month = month + '-01';
    if (className) args.p_class_name = className;
    const { data, error } = await nexoraClient.rpc('attendance_leaderboard', args);
    if (error) return { ok: false, missing: error.code === 'PGRST202' || /attendance_leaderboard/.test(error.message || ''), error };
    return { ok: true, enabled: data?.enabled !== false, month: data?.month, through: data?.through, rows: data?.rows || [] };
  }

  // rows: from load(). options.details shows Full / Half / Late (teachers);
  // options.limit shows the top N plus the student's own row if it is lower.
  function render(container, rows, options = {}) {
    container.replaceChildren();
    if (!rows.length) { container.append(emptyNote(options.emptyText || 'No students yet.')); return; }
    const anyScore = rows.some(row => Number(row.score) > 0);
    let shown = rows;
    if (options.limit && rows.length > options.limit) {
      shown = rows.slice(0, options.limit);
      const me = rows.find(row => row.is_me);
      if (me && !shown.includes(me)) shown = shown.concat(me);
    }
    const list = document.createDocumentFragment();
    shown.forEach(row => {
      const item = document.createElement('div');
      item.className = 'student-row leaderboard-row' + (row.is_me ? ' leaderboard-me' : '');
      const rank = document.createElement('span');
      rank.className = 'leaderboard-rank num';
      rank.textContent = anyScore ? '#' + row.rank : '–';
      const main = document.createElement('div');
      main.className = 'row-main';
      const name = document.createElement('div');
      name.className = 'row-title';
      name.textContent = row.student_name + (row.is_me ? ' (you)' : '');
      const meta = document.createElement('span');
      meta.className = 'row-meta';
      meta.textContent = row.class_name + (options.details
        ? ' · ' + row.full_days + ' full · ' + row.half_days + ' half · ' + row.late_days + ' late'
        : '');
      main.append(name, meta);
      const points = document.createElement('span');
      points.className = 'row-side leaderboard-score num';
      points.textContent = score(row.score) + (Number(row.score) === 1 ? ' day' : ' days');
      item.append(rank, main, points);
      list.append(item);
    });
    container.append(list);
    if (!anyScore) container.append(emptyNote('No attendance yet this month. Ranks appear after the first day.'));
  }

  window.NexoraLeaderboard = Object.freeze({ load, render, monthLabel });
})();

/* NEXORA daily briefing: a short "Today" card at the top of the student,
   teacher and parent dashboards. (The Principal Hub dashboard already opens
   with its own day summary.)

     NexoraBriefing.init({ mount, key })      where the card goes; key = account
     NexoraBriefing.set('exam', [items])      each portal adds facts it already has
     NexoraBriefing.timetable(rows)           today's periods from the school timetable

   item: { icon: 'calendar', title: 'Exam in 3 days', detail: 'Maths · Mon, 7 Dec', go?: () => {} }

   Everything shown comes from data the page loaded for this account; when
   there is nothing real to say, there is no card. "Hide for today" keeps it
   closed until tomorrow (India date) on this device. */
(() => {
  const ORDER = ['timetable', 'attendance', 'exam', 'assignments', 'news'];
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const state = { mount: null, key: '', sources: {}, el: null };
  const today = () => (window.NexoraTime ? NexoraTime.today() : new Date().toISOString().slice(0, 10));
  const hiddenKey = () => 'nexora_briefing_hidden:' + state.key;
  const hiddenToday = () => { try { return localStorage.getItem(hiddenKey()) === today(); } catch (_) { return false; } };

  const CSS = `
.nxb { display: grid; gap: 12px; padding: 16px 18px; border-radius: var(--radius-lg, 14px); border: 1px solid var(--line); background: var(--bg);
  box-shadow: var(--shadow-sm); animation: nx-rise var(--dur-page, 300ms) var(--ease-out, ease) both; }
.nxb-head { display: flex; align-items: baseline; gap: 10px; }
.nxb-head h2 { font-size: 15px; }
.nxb-head span { font-size: 12.5px; color: var(--accent); font-weight: 650; letter-spacing: .02em; }
.nxb-head .btn { margin-left: auto; height: 30px; padding: 0 10px; font-size: 12.5px; }
.nxb-items { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; }
.nxb-item { display: flex; gap: 12px; align-items: flex-start; padding: 12px; border-radius: 12px; background: var(--bg-subtle, transparent); border: 1px solid transparent;
  color: var(--text); font: inherit; text-align: left; min-width: 0; }
button.nxb-item { cursor: pointer; transition: border-color var(--dur-hover, 180ms) ease, transform var(--dur-hover, 180ms) var(--ease, ease); }
button.nxb-item:hover { border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); transform: translateY(-1px); }
.nxb-ico { width: 34px; height: 34px; flex: 0 0 34px; border-radius: 10px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); }
.nxb-ico i { width: 18px; height: 18px; background: currentColor; -webkit-mask: var(--ico) center / 18px 18px no-repeat; mask: var(--ico) center / 18px 18px no-repeat; }
.nxb-item strong { display: block; font-size: 13.5px; font-weight: 650; }
.nxb-item small { display: block; margin-top: 2px; font-size: 12.5px; color: var(--text-2); line-height: 1.45; overflow-wrap: anywhere; }
.nxb-item.warn .nxb-ico { background: var(--warn-soft, var(--accent-soft)); color: var(--warn, var(--accent)); }
@media (max-width: 767px) { .nxb { padding: 14px; } .nxb-items { grid-template-columns: 1fr; } }`;

  function injectStyle() {
    if (document.getElementById('nxb-style')) return;
    const style = document.createElement('style');
    style.id = 'nxb-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  function render() {
    const items = ORDER.flatMap(name => state.sources[name] || []);
    if (!state.mount || !items.length || hiddenToday()) { state.el?.remove(); state.el = null; return; }
    injectStyle();
    const fresh = !state.el;
    if (fresh) {
      state.el = document.createElement('section');
      state.el.className = 'nxb';
      state.el.setAttribute('aria-labelledby', 'nxbTitle');
    }
    const label = window.NexoraTime ? NexoraTime.dayLabel(today()) : '';
    state.el.innerHTML = `<div class="nxb-head"><h2 id="nxbTitle">Today</h2><span></span><button type="button" class="btn btn-ghost" data-hide>Hide for today</button></div><div class="nxb-items"></div>`;
    state.el.querySelector('.nxb-head span').textContent = label;
    state.el.querySelector('[data-hide]').addEventListener('click', () => {
      try { localStorage.setItem(hiddenKey(), today()); } catch (_) {}
      render();
    });
    const list = state.el.querySelector('.nxb-items');
    items.forEach(item => {
      const row = document.createElement(item.go ? 'button' : 'div');
      if (item.go) { row.type = 'button'; row.addEventListener('click', item.go); }
      row.className = 'nxb-item' + (item.tone ? ' ' + item.tone : '');
      const ico = document.createElement('span');
      ico.className = 'nxb-ico';
      ico.setAttribute('aria-hidden', 'true');
      const glyph = document.createElement('i');
      glyph.style.setProperty('--ico', `var(--i-${item.icon || 'dot'})`);
      ico.append(glyph);
      const text = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = item.title;
      text.append(title);
      if (item.detail) { const detail = document.createElement('small'); detail.textContent = item.detail; text.append(detail); }
      row.append(ico, text);
      list.append(row);
    });
    if (fresh) state.mount.prepend(state.el);
    // Once in, later updates should not replay the entrance.
    else state.el.style.animation = 'none';
  }

  // Today's periods from the school timetable rows (day_of_week, start_time, title, room).
  function timetable(rows) {
    const p = window.NexoraTime ? NexoraTime.parts() : { weekday: new Date().getDay(), time: '' };
    const day = DAYS[p.weekday];
    const periods = (rows || []).filter(r => r.day_of_week === day && r.period_type !== 'break')
      .sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
    if (!periods.length) { set('timetable', []); return; }
    const hm = t => String(t || '').slice(0, 5);
    const now = p.time || '';
    const next = periods.find(r => hm(r.end_time) > now);
    const title = next
      ? (hm(next.start_time) <= now ? `Now: ${next.title}` : `Next: ${next.title} at ${hm(next.start_time)}`)
      : `${periods.length} period${periods.length > 1 ? 's' : ''} today, all done`;
    const detail = periods.slice(0, 5).map(r => `${hm(r.start_time)} ${r.title}${r.room ? ' (' + r.room + ')' : ''}`).join(' · ') + (periods.length > 5 ? ` · +${periods.length - 5} more` : '');
    set('timetable', [{ icon: 'calendar', title, detail }]);
  }

  function set(name, items) {
    state.sources[name] = Array.isArray(items) ? items.filter(Boolean) : [];
    render();
  }

  function init({ mount, key }) {
    if (!mount) return;
    // A different account on this page: forget the previous account's facts.
    if (state.key && state.key !== key) state.sources = {};
    state.mount = mount;
    state.key = key || 'portal';
    render();
  }

  window.NexoraBriefing = { init, set, timetable };
})();

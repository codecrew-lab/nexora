/* NEXORA first-time tour, for all four portals.

   Someone using a portal for the first time on this device gets a guided
   tour automatically, right after the welcome: one step for every option the
   page shows them (each sidebar section, search, notifications, the Today
   card, the account menu). The steps are built from the page's own links and
   buttons, so a role only ever sees its own sections. On phones the menu
   drawer opens for the sidebar steps.

   "Skip tour" or Esc ends it; either way it does not start again on this
   device. NexoraTour.start() runs it again (Settings: "Show the tour again"). */
(() => {
  const page = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
  const role = page === 'teacher.html' ? 'teacher' : page === 'parent.html' ? 'parent' : page === 'principal.html' ? 'principal' : page === 'index.html' || page === '' ? 'student' : '';
  if (!role) return;
  const KEY = 'nexora_tour:' + role;
  const reduced = () => document.documentElement.classList.contains('nx-reduce-motion') || !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const get = () => { try { return localStorage.getItem(KEY); } catch (_) { return 'unknown'; } };
  const put = value => { try { localStorage.setItem(KEY, value); } catch (_) {} };

  // What each section is for, by its link. Links not listed get a plain "Open …".
  const ABOUT = {
    'index.html': 'Your day at a glance: exams, tasks, assignments and messages.',
    'classroom.html': 'Assignments from your teachers and your class materials.',
    'timetable.html': 'Your week, period by period.',
    'planner.html': 'Plan your own study tasks and tick them off.',
    'exam.html': 'Your exams, with a countdown to the next one.',
    'attendance.html': 'Every day you were marked, including RFID taps at the gate.',
    'marks.html': 'Your marks and published results.',
    'analytics.html': 'Charts of your attendance, work and results over time.',
    '#overview': 'Your classes at a glance, with quick actions.',
    '#students': 'Add students, set their logins and link RFID cards.',
    '#attendance': 'Mark attendance; RFID taps are already filled in.',
    '#leaderboard': 'Who is doing best, by class.',
    '#rfid': 'Card readers, unknown cards and the live tap feed.',
    '#assignments': 'Publish work to everyone, a class or one student.',
    '#completion': 'See who has finished each assignment.',
    '#marks': 'Enter marks for an exam or test.',
    '#exams': 'Schedule exams that appear in students’ portals.',
    '#timetable': 'The school timetable, period by period.',
    '#notify': 'Send a phone notification to students and parents.',
    '#dashboard': 'The whole school today, from live records.',
    '#teachers': 'Add teachers, set their classes and view their codes.',
    '#parents': 'Parent requests and who has been viewing reports.',
    '#academics': 'Results and performance across classes and subjects.',
    '#announcements': 'Messages to students, parents and teachers.',
    '#notifications': 'Phone notifications and their delivery.',
    '#reports': 'Printable reports for attendance, marks and more.',
    '#settings': 'School details, security and what parents can see.',
    '#audit': 'A record of every change made in the hub.',
    'https://codecrew-lab.github.io/vellora/': 'VELLORA, the digital library: books and stories to read. Opens in a new tab.',
  };
  const label = el => { const copy = el.cloneNode(true); copy.querySelectorAll('.nav-count, .badge, small').forEach(n => n.remove()); return copy.textContent.replace(/\s+/g, ' ').trim(); };

  function buildSteps() {
    const steps = [];
    const add = (el, title, text) => { if (el && !steps.some(s => s.el === el)) steps.push({ el, title, text }); };
    const one = selector => document.querySelector(selector);
    if (role === 'parent') {
      add(one('.kpis'), 'At a glance', 'Your child’s attendance, study activity and homework.');
      add(one('.nxb'), 'Today', 'Today’s attendance and homework that needs attention.');
      add(one('#hwTitle')?.closest('.pane'), 'Homework', 'Everything set by the teachers, pending first.');
      add(one('#attTitle')?.closest('.pane'), 'Attendance', 'Each school day, with the RFID entry time when your child tapped in.');
      add(one('#pContactSection'), 'Contact the school', 'Send a request to the principal; the reply appears here.');
      add(one('#parentLibrary'), 'Digital library', 'VELLORA: books and stories to read with your child, right here in NEXORA.');
      add(one('.nxn-bell'), 'Notifications', 'Messages from the school, with unread ones marked.');
      add(one('#parentSwitchStudent'), 'Switch child', 'See another child’s report with their student code.');
      add(one('#themeToggle'), 'Light or dark', 'Choose Pearl Light or Obsidian Dark.');
      add(one('#parentSignOut'), 'Sign out', 'Forget this child’s code on this device.');
      return steps;
    }
    if (role === 'principal') {
      add(one('.hero'), 'Today at a glance', 'Who is in school, who is late and what needs you now.');
      add(one('.metrics'), 'Live numbers', 'Tap any number to open the section behind it.');
      add(one('#searchBtn'), 'Search everything', 'Find a student or teacher, or jump anywhere. Ctrl K works too.');
      document.querySelectorAll('#nav a[data-view]').forEach(a => add(a, label(a), ABOUT['#' + a.dataset.view] || 'Open ' + label(a) + '.'));
      add(one('#nav a[data-library]'), 'Digital library', 'VELLORA, the digital library: books and stories to read, right here in NEXORA.');
      add(one('.sb-actions [data-theme-toggle]'), 'Light or dark', 'Choose Pearl Light or Obsidian Dark.');
      add(one('#signOut'), 'Sign out', 'Ends your session on this device.');
      return steps;
    }
    // Student and teacher: the Today card first, then every sidebar section.
    add(one('.nxb'), 'Today', role === 'teacher' ? 'Today’s periods and whether attendance has been recorded.' : 'Your periods, exams and work that needs attention today.');
    if (role === 'teacher') add(one('.action-list'), 'Quick actions', 'The jobs you do most, one tap away.');
    document.querySelectorAll('#aurawaySidebar .nav-links a[href]').forEach(a => add(a, label(a), ABOUT[a.getAttribute('href')] || (a.hasAttribute('data-library') ? 'VELLORA, the digital library: books and stories to read, right here in NEXORA.' : 'Open ' + label(a) + '.')));
    add(one('.nxp-trigger'), 'Search', 'Jump to any section or action. On a keyboard, press Ctrl K.');
    add(one('.nxn-bell'), 'Notifications', 'Messages from the principal, with unread ones marked.');
    if (role === 'student') add(one('.topbar-actions details > summary'), 'Customize', 'Choose which sections your dashboard shows.');
    add(one('.nx-profile'), 'Your account', role === 'teacher' ? 'Theme, switch portal and sign out.' : 'Settings, theme, siblings, switch portal and sign out.');
    return steps;
  }

  const CSS = `
.nxt-ring { position: fixed; z-index: 1800; border-radius: 12px; pointer-events: none; box-shadow: 0 0 0 2px var(--accent, var(--gold)), 0 0 0 9999px rgba(6, 6, 8, .58);
  transition: top var(--dur-comp, 240ms) var(--ease-out, ease), left var(--dur-comp, 240ms) var(--ease-out, ease), width var(--dur-comp, 240ms) var(--ease-out, ease), height var(--dur-comp, 240ms) var(--ease-out, ease); }
.nxt-card { position: fixed; z-index: 1801; width: min(320px, calc(100vw - 24px)); display: grid; gap: 8px; padding: 16px; border-radius: 14px;
  background: var(--bg, var(--panel)); color: var(--text); border: 1px solid var(--line-strong, var(--line)); box-shadow: var(--shadow-lg, var(--shadow));
  animation: nxt-in var(--dur-comp, 240ms) var(--ease-spring, ease) both; }
.nxt-card small { font-size: 11.5px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase; color: var(--accent, var(--gold)); }
.nxt-card strong { font-size: 15px; }
.nxt-card p { font-size: 13px; color: var(--text-2); line-height: 1.5; }
.nxt-bar { height: 3px; border-radius: 3px; background: var(--line); overflow: hidden; }
.nxt-bar i { display: block; height: 100%; background: var(--accent, var(--gold)); transform-origin: left; transition: transform var(--dur-comp, 240ms) var(--ease-out, ease); }
.nxt-actions { display: flex; gap: 8px; align-items: center; margin-top: 4px; }
.nxt-actions .btn:first-child { margin-right: auto; }
@keyframes nxt-in { from { opacity: 0; transform: translateY(8px); } }
@media (prefers-reduced-motion: reduce) { .nxt-card { animation: none; } .nxt-ring, .nxt-bar i { transition: none; } }
html.nx-reduce-motion .nxt-card { animation: none; }`;

  function injectStyle() {
    if (document.getElementById('nxt-style')) return;
    const style = document.createElement('style');
    style.id = 'nxt-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  const visible = el => { if (!el || !el.isConnected) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth && getComputedStyle(el).visibility !== 'hidden'; };
  const laidOut = el => !!el && el.getClientRects().length > 0;
  const btn = (text, cls, onClick) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-sm ' + cls; b.textContent = text; b.addEventListener('click', onClick); return b; };

  // Phone menu drawer: open it for steps inside the sidebar.
  const drawer = () => document.querySelector('#aurawaySidebar, #sidebar');
  const drawerOpen = () => document.body.classList.contains('sidebar-open') || document.getElementById('app')?.classList.contains('nav-open');
  const toggleDrawer = () => (document.getElementById('menuToggle') || document.getElementById('menuBtn'))?.click();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  let active = null;
  function start() {
    if (active) return;
    // Steps whose control is laid out (a closed drawer still counts; a hidden feature does not).
    const steps = buildSteps().filter(step => laidOut(step.el) && (visible(step.el) || drawer()?.contains(step.el)));
    if (!steps.length) return;
    injectStyle();
    put('done');
    const back = document.activeElement;
    let openedDrawer = false;
    const ring = document.createElement('div');
    ring.className = 'nxt-ring';
    const card = document.createElement('div');
    card.className = 'nxt-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-live', 'polite');
    card.setAttribute('aria-label', 'Tour');
    document.body.append(ring, card);
    let index = 0;
    let token = 0;
    const end = () => {
      ring.remove(); card.remove();
      if (openedDrawer && drawerOpen()) toggleDrawer();
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
      active = null;
      back?.focus?.();
    };
    function place() {
      const step = steps[index];
      const r = step.el.getBoundingClientRect();
      const pad = 5;
      Object.assign(ring.style, { top: r.top - pad + 'px', left: r.left - pad + 'px', width: r.width + pad * 2 + 'px', height: r.height + pad * 2 + 'px' });
      const w = card.offsetWidth, h = card.offsetHeight;
      // Beside the control when there is room, otherwise below or above it.
      let left = r.right + 16, top = r.top;
      if (left + w > innerWidth - 12) { left = Math.min(Math.max(12, r.left), innerWidth - w - 12); top = r.bottom + 14; if (top + h > innerHeight - 12) top = r.top - h - 14; }
      card.style.left = Math.round(left) + 'px';
      card.style.top = Math.round(Math.min(Math.max(12, top), innerHeight - h - 12)) + 'px';
    }
    async function show(i) {
      const mine = ++token;
      index = i;
      const step = steps[index];
      // Inside the closed phone drawer: open it first; leaving it: close it again.
      const inDrawer = drawer()?.contains(step.el);
      if (inDrawer && !visible(step.el) && !drawerOpen()) { toggleDrawer(); openedDrawer = true; await wait(reduced() ? 30 : 300); }
      else if (!inDrawer && openedDrawer && drawerOpen()) { toggleDrawer(); openedDrawer = false; await wait(reduced() ? 30 : 260); }
      if (mine !== token) return;
      step.el.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      card.replaceChildren();
      const count = document.createElement('small');
      count.textContent = `${index + 1} of ${steps.length}`;
      const bar = document.createElement('div');
      bar.className = 'nxt-bar';
      bar.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('i');
      fill.style.transform = `scaleX(${(index + 1) / steps.length})`;
      bar.append(fill);
      const title = document.createElement('strong');
      title.textContent = step.title;
      const text = document.createElement('p');
      text.textContent = step.text;
      const actions = document.createElement('div');
      actions.className = 'nxt-actions';
      actions.append(btn('Skip tour', 'btn-ghost', end));
      if (index > 0) actions.append(btn('Back', '', () => show(index - 1)));
      const last = index === steps.length - 1;
      const next = btn(last ? 'Finish' : 'Next', 'btn-primary btn-gold', () => (last ? end() : show(index + 1)));
      actions.append(next);
      card.append(count, bar, title, text, actions);
      card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
      place();
      // Again once a sliding drawer or smooth layout change has settled.
      [180, 420].forEach(ms => setTimeout(() => { if (mine === token && active) place(); }, ms));
      next.focus({ preventScroll: true });
    }
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); end(); }
      else if (event.key === 'ArrowRight' && index < steps.length - 1) show(index + 1);
      else if (event.key === 'ArrowLeft' && index > 0) show(index - 1);
    };
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    active = { end };
    show(0);
  }

  // First time on this device: start once signed in, the dashboard is on
  // screen and the welcome has finished.
  const ready = () => {
    if (document.querySelector('.nxw, .nxp-scrim, .modal-scrim, .palette-scrim, dialog[open]') || document.documentElement.classList.contains('nxw-pending')) return false;
    if (role === 'student') return !!window.NEXORA_CURRENT_STUDENT && visible(document.querySelector('.dash-student'));
    if (role === 'teacher') return visible(document.getElementById('teacherCommandCenter'));
    if (role === 'parent') return visible(document.getElementById('parentReportCard'));
    return visible(document.querySelector('#app .metrics'));
  };
  if (!get()) {
    let tries = 0;
    const timer = setInterval(() => {
      if (++tries > 120 || get()) { clearInterval(timer); return; }
      // A moment after everything is in, so the steps point at settled controls.
      if (ready()) { clearInterval(timer); setTimeout(() => { if (ready() && !get()) start(); }, 900); }
    }, 700);
  }

  window.NexoraTour = { start, reset: () => { try { localStorage.removeItem(KEY); } catch (_) {} } };
})();

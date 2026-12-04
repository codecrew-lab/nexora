/* NEXORA welcome: a short, personal entrance each time a portal is opened.
   Shared by the student, teacher and parent portals and the Principal Hub.

   Each portal calls it when its dashboard appears for a signed-in person,
   with the real name from that sign-in:

     NexoraWelcome.opened({ role: 'student', name: 'Asha Rao', force })

   It plays once per visit (a new tab or launching the app), and always right
   after signing in (force). Moving between sections or pages in the same
   visit does not replay it, and it never runs for a failed sign-in. When a
   saved sign-in is found, a theme-coloured curtain covers the page until the
   portal has checked it, so the dashboard never flashes first. The student
   portal reloads the page after signing in, so it marks the welcome as
   pending first:

     NexoraWelcome.expect('student')   // just before the reload

   and after the reload a theme-coloured curtain covers the page until the
   profile is confirmed (play) or sign-in turns out to have failed (cancel),
   so the dashboard never flashes first. The pending mark holds only the
   role, never a name or code, and is cleared the moment it is read.

   About 2.8 seconds in all; any click, tap or key skips it. Reduced motion:
   a brief still card instead of movement. Only opacity and transform
   animate. The page underneath keeps loading its data the whole time. */
(() => {
  // Display preferences from Settings (this device), applied before the page
  // draws: reduced motion and compact density. (This file loads early in
  // every portal.)
  try {
    if (localStorage.getItem('nexora_motion') === 'reduce') document.documentElement.classList.add('nx-reduce-motion');
    if (localStorage.getItem('nexora_density') === 'compact') document.documentElement.classList.add('nx-compact');
  } catch (_) {}

  const PENDING = 'nexora-welcome-pending';
  const ROLES = {
    student: { portal: 'Student Portal', message: () => 'Your learning journey continues.' },
    teacher: { portal: 'Teacher Portal', message: () => 'Your classroom is ready. Let’s make today meaningful.' },
    parent: { portal: 'Parent Portal', message: child => child ? `Stay connected with ${child}’s learning journey.` : 'Stay connected with your child’s learning journey.' },
    principal: { portal: 'Principal Hub', message: () => 'Your school command centre is ready.' },
  };
  const root = document.documentElement;
  const reduced = () => document.documentElement.classList.contains('nx-reduce-motion') || !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);

  const CSS = `
html:has(.nxw), html.nxw-pending { overflow: hidden; }
html.nxw-pending body::before { content: ""; position: fixed; inset: 0; z-index: 2147483000; background: var(--nxw-bg); }
html { --nxw-bg: #0b0b0d; --nxw-text: #f2efe8; --nxw-muted: #bfb8a9; --nxw-faint: #938c7e; --nxw-gold: #d9b45a; --nxw-glow: rgba(217, 180, 90, .16); }
html[data-theme="light"] { --nxw-bg: #f6f3ed; --nxw-text: #1c1913; --nxw-muted: #4e4638; --nxw-faint: #6c6352; --nxw-gold: #8a6213; --nxw-glow: rgba(184, 134, 43, .14); }
.nxw { position: fixed; inset: 0; z-index: 2147483001; display: grid; place-items: center; padding: 24px 20px; overflow: hidden; cursor: default;
  background: var(--nxw-bg); color: var(--nxw-text); font-family: Inter, "Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif;
  -webkit-font-smoothing: antialiased; animation: nxw-fade 280ms ease both; }
.nxw.from-curtain { animation: none; }
.nxw-glow { position: absolute; left: 50%; top: 46%; width: min(1100px, 160vw); aspect-ratio: 1; margin: calc(min(1100px, 160vw) / -2) 0 0 calc(min(1100px, 160vw) / -2);
  background: radial-gradient(closest-side, var(--nxw-glow), transparent 70%); pointer-events: none; animation: nxw-glow 1100ms cubic-bezier(.16, 1, .3, 1) both; }
.nxw-glow::after { content: ""; position: absolute; inset: 30%; border-radius: 50%; background: radial-gradient(closest-side, var(--nxw-glow), transparent); }
.nxw-stage { position: relative; display: grid; justify-items: center; text-align: center; width: min(100%, 760px); }
.nxw-brand { display: inline-flex; align-items: center; gap: 12px; animation: nxw-brand 620ms cubic-bezier(.16, 1, .3, 1) 120ms both; }
.nxw-brand img { width: 44px; height: 44px; border-radius: 12px; box-shadow: 0 0 0 1px color-mix(in srgb, var(--nxw-gold) 30%, transparent), 0 10px 30px -12px var(--nxw-glow); }
.nxw-brand span { font-size: 15px; font-weight: 700; letter-spacing: .34em; margin-right: -.34em; }
.nxw-rule { width: 64px; height: 1px; margin: 26px 0 22px; background: linear-gradient(90deg, transparent, var(--nxw-gold), transparent);
  transform-origin: center; animation: nxw-rule 560ms cubic-bezier(.65, 0, .35, 1) 380ms both; }
.nxw-line { display: block; overflow: hidden; padding: .06em 0 .1em; }
.nxw-line > span { display: block; animation: nxw-up 640ms cubic-bezier(.16, 1, .3, 1) both; }
.nxw-eyebrow { font-size: 12.5px; font-weight: 650; letter-spacing: .32em; margin-right: -.32em; text-transform: uppercase; color: var(--nxw-gold); }
.nxw-eyebrow > span { animation-delay: 560ms; }
.nxw-name { margin-top: 10px; font-size: clamp(34px, 7.2vw, 66px); font-weight: 720; letter-spacing: -.03em; line-height: 1.06; overflow-wrap: anywhere; text-wrap: balance; }
.nxw-name > span { animation-delay: 680ms; }
.nxw-message { margin-top: 16px; max-width: 34ch; font-size: clamp(15px, 2.1vw, 18px); line-height: 1.5; color: var(--nxw-muted); text-wrap: balance;
  animation: nxw-rise 560ms cubic-bezier(.16, 1, .3, 1) 980ms both; }
.nxw-portal { position: absolute; left: 0; right: 0; bottom: max(26px, env(safe-area-inset-bottom)); text-align: center; font-size: 11.5px; font-weight: 600;
  letter-spacing: .24em; margin-right: -.24em; text-transform: uppercase; color: var(--nxw-faint); animation: nxw-fade 600ms ease 1100ms both; }
.nxw.leaving { animation: nxw-out 460ms ease 120ms forwards; pointer-events: none; }
.nxw.leaving .nxw-stage { animation: nxw-stage-out 420ms cubic-bezier(.4, 0, .2, 1) forwards; }
.nxw.leaving .nxw-glow { animation: nxw-out 420ms ease forwards; }
@keyframes nxw-fade { from { opacity: 0; } }
@keyframes nxw-out { to { opacity: 0; } }
@keyframes nxw-glow { from { opacity: 0; transform: scale(.82); } }
@keyframes nxw-brand { from { opacity: 0; transform: translateY(8px) scale(.94); } }
@keyframes nxw-rule { from { opacity: 0; transform: scaleX(0); } }
@keyframes nxw-up { from { opacity: 0; transform: translateY(105%); } }
@keyframes nxw-rise { from { opacity: 0; transform: translateY(8px); } }
@keyframes nxw-stage-out { to { opacity: 0; transform: translateY(-14px) scale(.985); } }
@media (max-width: 480px) { .nxw-brand img { width: 38px; height: 38px; } .nxw-rule { margin: 22px 0 18px; } .nxw-eyebrow { font-size: 11.5px; } }
.nx-reduce-motion .nxw, .nx-reduce-motion .nxw *, .nx-reduce-motion .nxw *::after { animation: none !important; }
@media (prefers-reduced-motion: reduce) {
  .nxw, .nxw *, .nxw *::after { animation: none !important; }
  .nxw { transition: opacity 180ms ease; }
  .nxw.leaving { opacity: 0; }
}`;

  function injectStyle() {
    if (document.getElementById('nxw-style')) return;
    const style = document.createElement('style');
    style.id = 'nxw-style';
    style.textContent = CSS;
    (document.head || root).appendChild(style);
  }

  // ------------------------------------------------------------------ pending (student reload)
  function readPending() {
    try { return sessionStorage.getItem(PENDING); } catch (_) { return null; }
  }
  function clearPending() {
    try { sessionStorage.removeItem(PENDING); } catch (_) {}
  }
  let curtainTimer = 0;
  function liftCurtain() {
    clearTimeout(curtainTimer);
    root.classList.remove('nxw-pending');
  }
  const pendingRole = readPending();
  if (pendingRole && ROLES[pendingRole]) {
    injectStyle();
    root.classList.add('nxw-pending');
    // Never trap anyone behind the curtain: if the page has not confirmed
    // the sign-in within a few seconds, show it as it is.
    curtainTimer = setTimeout(() => { liftCurtain(); clearPending(); }, 6000);
  }

  // ------------------------------------------------------------------ every visit
  // The welcome also plays each time a portal is opened (a new tab or the
  // app being launched) while already signed in; moving between sections in
  // the same visit does not replay it. A visit is this tab's session.
  const page = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
  const pageRole = page === 'teacher.html' ? 'teacher' : page === 'parent.html' ? 'parent' : page === 'principal.html' ? 'principal' : page === 'portals.html' ? '' : 'student';
  const shownKey = role => 'nexora-welcome-shown:' + role;
  const shownThisVisit = role => { try { return sessionStorage.getItem(shownKey(role)) === '1'; } catch (_) { return true; } };
  // Only a hint that a saved sign-in exists (nothing secret is read): the
  // portal itself still checks it with the server before anything is shown.
  const savedSignIn = () => {
    try {
      if (pageRole === 'principal') return !!sessionStorage.getItem('nexora-principal-token');
      if (pageRole === 'parent') return !!localStorage.getItem('NEXORA_parent_remembered_student_v1');
      return !!localStorage.getItem('nexora-' + pageRole + '-session');
    } catch (_) { return false; }
  };
  if (!root.classList.contains('nxw-pending') && pageRole && !shownThisVisit(pageRole) && savedSignIn()) {
    injectStyle();
    root.classList.add('nxw-pending');
    curtainTimer = setTimeout(liftCurtain, 6000);
  }

  // ------------------------------------------------------------------ the dashboard emerging
  function revealPage() {
    if (reduced() || typeof Element.prototype.animate !== 'function') return;
    const nav = document.querySelector('sidebar#aurawaySidebar, aside#sidebar');
    const bar = document.querySelector('.app-main > .topbar, .main > .topbar, .topbar');
    const content = [...document.querySelectorAll('.app-main > :not(.topbar), #view > *, .view:not([hidden]) > *, .panes > *, .kpis > *')]
      .filter((el, i, all) => el.offsetParent !== null && all.indexOf(el) === i && !all.some(other => other !== el && other.contains(el) && all.indexOf(other) < all.indexOf(el)))
      .slice(0, 10);
    const easing = 'cubic-bezier(.16, 1, .3, 1)';
    if (nav) nav.animate([{ opacity: 0, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'none' }], { duration: 560, easing, fill: 'backwards' });
    if (bar) bar.animate([{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], { duration: 520, easing, delay: 40, fill: 'backwards' });
    content.forEach((el, i) => el.animate([{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }],
      { duration: 600, easing, delay: 90 + i * 55, fill: 'backwards' }));
  }

  // ------------------------------------------------------------------ play
  let active = null;
  function play({ role, name, child } = {}) {
    const config = ROLES[role];
    try { if (config) sessionStorage.setItem(shownKey(role), '1'); } catch (_) {}
    const fromCurtain = root.classList.contains('nxw-pending');
    clearPending();
    if (!config || active) { liftCurtain(); return; }
    injectStyle();
    const cleanName = String(name || '').trim();
    // A generic label is not a name: welcome them without one.
    const realName = cleanName && !/^(teacher|student|parent|principal|admin)$/i.test(cleanName) ? cleanName : '';

    const overlay = document.createElement('div');
    overlay.className = 'nxw' + (fromCurtain ? ' from-curtain' : '');
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-live', 'polite');
    const glow = document.createElement('div');
    glow.className = 'nxw-glow';
    glow.setAttribute('aria-hidden', 'true');
    const stage = document.createElement('div');
    stage.className = 'nxw-stage';
    const brand = document.createElement('div');
    brand.className = 'nxw-brand';
    brand.setAttribute('aria-hidden', 'true');
    const logo = document.createElement('img');
    logo.src = 'pwa-icon.svg';
    logo.alt = '';
    logo.width = 44;
    logo.height = 44;
    const word = document.createElement('span');
    word.textContent = 'NEXORA';
    brand.append(logo, word);
    const rule = document.createElement('div');
    rule.className = 'nxw-rule';
    rule.setAttribute('aria-hidden', 'true');
    const line = (cls, text) => {
      const outer = document.createElement('div');
      outer.className = 'nxw-line ' + cls;
      const inner = document.createElement('span');
      inner.textContent = text;
      outer.appendChild(inner);
      return outer;
    };
    stage.append(brand, rule, line('nxw-eyebrow', 'Welcome back'));
    if (realName) stage.append(line('nxw-name', realName));
    else stage.querySelector('.nxw-eyebrow').classList.replace('nxw-eyebrow', 'nxw-name');
    const message = document.createElement('p');
    message.className = 'nxw-message';
    message.textContent = config.message(String(child || '').trim().split(/\s+/)[0] || '');
    stage.append(message);
    const portal = document.createElement('div');
    portal.className = 'nxw-portal';
    portal.setAttribute('aria-hidden', 'true');
    portal.textContent = config.portal;
    overlay.append(glow, stage, portal);
    document.body.appendChild(overlay);
    liftCurtain();

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      document.removeEventListener('keydown', onKey, true);
      overlay.classList.add('leaving');
      revealPage();
      setTimeout(() => { overlay.remove(); active = null; }, reduced() ? 220 : 620);
    };
    const onKey = event => { if (!event.ctrlKey && !event.metaKey && !event.altKey) finish(); };
    overlay.addEventListener('pointerdown', finish);
    document.addEventListener('keydown', onKey, true);
    const timer = setTimeout(finish, reduced() ? 1100 : 2250);
    active = { finish };
  }

  window.NexoraWelcome = {
    // Before a page reload that follows a successful sign-in.
    expect(role) { if (ROLES[role]) try { sessionStorage.setItem(PENDING, role); } catch (_) {} },
    // Is a welcome waiting for this page (after expect + reload)?
    pending: role => pendingRole === role && root.classList.contains('nxw-pending'),
    play,
    // The portal's dashboard is on screen for a signed-in person: welcome
    // them if this visit has not had it yet (force: they just signed in).
    opened({ role, name, child, force = false } = {}) {
      if (!force && shownThisVisit(role)) { liftCurtain(); clearPending(); return; }
      play({ role, name, child });
    },
    // Sign-in turned out not to be valid: no welcome, show the page.
    cancel() { clearPending(); liftCurtain(); },
    skip() { active?.finish(); },
  };
})();

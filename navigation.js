/* NEXORA shared page behaviour: theme toggle, phone navigation drawer and
   the active-page highlight. Loaded (deferred) by every portal page.

   Each page sets the theme in a tiny inline <head> script before the CSS
   loads, so there is no flash. This file only handles the toggle. */
(() => {
  const root = document.documentElement;

  // ------------------------------------------------------------------ theme
  function labelThemeToggles() {
    const dark = root.getAttribute('data-theme') === 'dark';
    document.querySelectorAll('#themeToggle, [data-theme-toggle]').forEach(button => {
      button.textContent = dark ? 'Light mode' : 'Dark mode';
      button.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    });
    markFootIcons();
  }

  // Icons for the sidebar footer (style.css: .sidebar-foot [data-ico]).
  function markFootIcons() {
    document.querySelectorAll('.sidebar-foot a, .sidebar-foot button').forEach(el => {
      const text = (el.textContent || '').trim().toLowerCase();
      const kind = el.matches('#themeToggle, [data-theme-toggle]') ? (root.getAttribute('data-theme') === 'dark' ? 'theme-light' : 'theme-dark')
        : el.classList.contains('switcher-trigger') || /switch portal/.test(text) ? 'switch'
        : /sign out|log out/.test(text) ? 'signout'
        : /setting/.test(text) ? 'settings'
        : /sibling/.test(text) ? 'siblings'
        : /install/.test(text) ? 'install' : '';
      if (!kind) return;
      el.dataset.ico = kind;
      el.classList.add('nx-has-ico');
    });
  }
  // Footer buttons that other scripts add later (portal switcher, sign-out).
  [300, 1500].forEach(ms => setTimeout(markFootIcons, ms));
  document.addEventListener('click', event => {
    if (!event.target.closest('#themeToggle, [data-theme-toggle]')) return;
    const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    const apply = () => {
      root.setAttribute('data-theme', next);
      try { localStorage.setItem('auraway_theme', next); } catch (_) {}
      document.querySelectorAll('meta[name="theme-color"]').forEach(meta => meta.setAttribute('content', next === 'dark' ? '#0b0b0d' : '#f6f3ed'));
      labelThemeToggles();
      // Canvas charts read their colours from CSS and redraw on this event.
      window.dispatchEvent(new CustomEvent('nexora:theme', { detail: { theme: next } }));
    };
    // The new theme spreads from the button (motion.js); otherwise colours
    // cross-fade instead of flashing (style.css: html.theme-switching).
    if (!(window.NexoraMotion && NexoraMotion.themeSwap(event, apply))) {
      if (!root.classList.contains('nx-reduce-motion') && (!window.matchMedia || !matchMedia('(prefers-reduced-motion: reduce)').matches)) {
        root.classList.add('theme-switching');
        clearTimeout(labelThemeToggles.timer);
        labelThemeToggles.timer = setTimeout(() => root.classList.remove('theme-switching'), 360);
      }
      apply();
    }
  });
  labelThemeToggles();

  // "Match device" (Settings): no saved theme, so the page follows the
  // device's light / dark setting, also when it changes while open.
  const deviceLight = window.matchMedia ? matchMedia('(prefers-color-scheme: light)') : null;
  const savedTheme = () => { try { return localStorage.getItem('auraway_theme'); } catch (_) { return null; } };
  function applyTheme(next) {
    root.setAttribute('data-theme', next);
    document.querySelectorAll('meta[name="theme-color"]').forEach(meta => meta.setAttribute('content', next === 'dark' ? '#0b0b0d' : '#f6f3ed'));
    labelThemeToggles();
    window.dispatchEvent(new CustomEvent('nexora:theme', { detail: { theme: next } }));
  }
  deviceLight?.addEventListener?.('change', event => {
    const saved = savedTheme();
    if (saved !== 'light' && saved !== 'dark') applyTheme(event.matches ? 'light' : 'dark');
  });
  // mode: 'dark' | 'light' | 'system'
  function setTheme(mode) {
    try {
      if (mode === 'system') localStorage.removeItem('auraway_theme');
      else localStorage.setItem('auraway_theme', mode);
    } catch (_) {}
    applyTheme(mode === 'system' ? (deviceLight?.matches ? 'light' : 'dark') : mode);
  }
  window.NexoraTheme = { set: setTheme, mode: () => { const saved = savedTheme(); return saved === 'light' || saved === 'dark' ? saved : 'system'; } };

  // ------------------------------------------------------------------ show / hide codes
  // Every secret-code and password box gets an eye button (style.css:
  // .reveal-btn). Added when a box first appears or gets focus, so it also
  // covers sign-in screens that scripts draw later.
  function addReveal(input) {
    if (!input || input.dataset.reveal || input.type !== 'password') return;
    input.dataset.reveal = '1';
    const wrap = document.createElement('span');
    wrap.className = 'reveal-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'reveal-btn';
    button.setAttribute('aria-label', 'Show');
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.setAttribute('aria-pressed', String(show));
      button.setAttribute('aria-label', show ? 'Hide' : 'Show');
      input.focus();
    });
    wrap.appendChild(button);
  }
  const scanReveal = () => document.querySelectorAll('input[type="password"]').forEach(addReveal);
  document.addEventListener('focusin', event => { if (event.target.matches && event.target.matches('input[type="password"]')) addReveal(event.target); });
  [0, 400, 1500].forEach(ms => setTimeout(scanReveal, ms));

  // ------------------------------------------------------------------ busy buttons
  // A button the person just clicked that the page then disables is working
  // on something real (saving, signing in): show a small spinner until the
  // page enables it again (style.css: .btn[aria-busy="true"]).
  let pressed = null;
  let pressedAt = 0;
  document.addEventListener('click', event => {
    const button = event.target.closest('button.btn, input[type="submit"].btn');
    if (button) { pressed = button; pressedAt = Date.now(); }
  }, true);
  document.addEventListener('submit', event => {
    const button = event.submitter || event.target.querySelector('button[type="submit"], button:not([type])');
    if (button) { pressed = button; pressedAt = Date.now(); }
  }, true);
  if ('MutationObserver' in window) {
    new MutationObserver(records => {
      records.forEach(({ target }) => {
        if (!target.classList || !target.classList.contains('btn')) return;
        if (target.disabled && target === pressed && Date.now() - pressedAt < 1500) target.setAttribute('aria-busy', 'true');
        else if (!target.disabled && target.getAttribute('aria-busy') === 'true') target.removeAttribute('aria-busy');
      });
    }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['disabled'] });
  }

  // ------------------------------------------------------------------ profile menu
  // The sidebar footer becomes one profile chip (initials, name, role) that
  // opens the account buttons the page already has (settings, theme, switch
  // portal, siblings, sign out). Buttons other scripts add later join the menu.
  // Names come from the signed-in account only (setProfile).
  let profile = null;
  function setupProfile() {
    const foot = document.querySelector('#aurawaySidebar .sidebar-foot');
    if (!foot || foot.querySelector('.nx-profile')) return;
    const menu = document.createElement('div');
    menu.className = 'nx-profile-menu';
    menu.id = 'nxProfileMenu';
    menu.hidden = true;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'nx-profile';
    chip.setAttribute('aria-expanded', 'false');
    chip.setAttribute('aria-controls', 'nxProfileMenu');
    chip.innerHTML = '<span class="nx-avatar" aria-hidden="true"></span><span class="nx-who"><strong></strong><small></small></span><span class="nx-chev" aria-hidden="true"></span>';
    const adopt = () => [...foot.children].forEach(child => { if (child !== chip && child !== menu) menu.appendChild(child); });
    adopt();
    foot.append(menu, chip);
    new MutationObserver(adopt).observe(foot, { childList: true });
    const setOpen = open => {
      menu.hidden = !open;
      chip.setAttribute('aria-expanded', String(open));
      foot.classList.toggle('nx-open', open);
    };
    chip.addEventListener('click', () => setOpen(menu.hidden));
    document.addEventListener('pointerdown', event => { if (!menu.hidden && !foot.contains(event.target)) setOpen(false); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && !menu.hidden) { setOpen(false); chip.focus(); } });
    // Picking something in the menu closes it (the theme toggle keeps it open).
    menu.addEventListener('click', event => { if (event.target.closest('a[href], button') && !event.target.closest('#themeToggle, [data-theme-toggle], .switcher')) setOpen(false); });
    profile = { chip };
    renderProfile();
  }
  let who = { name: '', role: '' };
  function renderProfile() {
    if (!profile) return;
    const role = who.role || (document.body.classList.contains('NEXORA-Teacher-portal') || location.pathname.endsWith('teacher.html') ? 'Teacher' : 'Student');
    const name = who.name && !/^(teacher|student)$/i.test(who.name) ? who.name : '';
    const initials = (name || role).split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
    profile.chip.querySelector('.nx-avatar').textContent = initials;
    profile.chip.querySelector('strong').textContent = name || 'Signed in';
    profile.chip.querySelector('small').textContent = role + (name ? '' : ' account');
    profile.chip.setAttribute('aria-label', 'Account menu: ' + (name || 'signed in') + ', ' + role);
  }
  setupProfile();
  if (window.NEXORA_CURRENT_STUDENT) { who = { name: window.NEXORA_CURRENT_STUDENT.student_name || '', role: 'Student' }; renderProfile(); }
  window.addEventListener('NEXORAStudentReady', event => { who = { name: event.detail?.profile?.student_name || '', role: 'Student' }; renderProfile(); });
  const sidebar = document.getElementById('aurawaySidebar');
  const toggle = document.getElementById('menuToggle');
  const backdrop = document.getElementById('menuBackdrop');
  // Same query as the phone block in style.css (portrait phones and landscape phones).
  const NEXORA_PHONE_QUERY = '(max-width: 767px), (max-width: 1023px) and (max-height: 500px)';
  const phone = () => window.matchMedia(NEXORA_PHONE_QUERY).matches;

  function setOpen(open) {
    document.body.classList.toggle('sidebar-open', open);
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu');
    }
    if (backdrop) backdrop.hidden = !open;
  }
  window.NexoraNav = { close: () => setOpen(false), setProfile: (name, role) => { who = { name: name || '', role: role || '' }; renderProfile(); } };

  if (sidebar && toggle) {
    toggle.addEventListener('click', () => setOpen(!document.body.classList.contains('sidebar-open')));
    backdrop?.addEventListener('click', () => setOpen(false));
    document.addEventListener('keydown', event => { if (event.key === 'Escape') setOpen(false); });
    window.addEventListener('resize', () => { if (!phone()) setOpen(false); });
    sidebar.addEventListener('click', event => { if (event.target.closest('a[href]') && phone()) setOpen(false); });
  }

  // ------------------------------------------------------------------ active page
  if (sidebar) {
    const currentPage = location.pathname.split('/').pop() || 'index.html';
    sidebar.querySelectorAll('a[href]').forEach(link => {
      const href = link.getAttribute('href');
      if (href.startsWith('#')) return; // in-page views (teacher portal) mark themselves
      const active = href === currentPage;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  }


  // ------------------------------------------------------------------ breadcrumb
  // "NEXORA · Teacher · Attendance" above the page title, from the sidebar's
  // portal label and the page's own heading (follows the teacher portal's views).
  (() => {
    const title = document.querySelector('.app-main .topbar-title');
    const h1 = title && title.querySelector('h1');
    if (!sidebar || !h1) return;
    const portal = (sidebar.querySelector('.brand small')?.textContent || '').trim();
    const crumbs = document.createElement('nav');
    crumbs.className = 'nx-crumbs';
    crumbs.setAttribute('aria-label', 'You are here');
    const draw = () => {
      const page = h1.id === 'greetingText' ? document.title.split('·')[0].trim() : h1.textContent.trim();
      crumbs.innerHTML = '';
      ['NEXORA', portal, page].filter(Boolean).forEach((text, i, all) => {
        if (i) crumbs.appendChild(document.createElement('i'));
        const el = document.createElement(i === all.length - 1 ? 'b' : 'span');
        el.textContent = text;
        crumbs.appendChild(el);
      });
    };
    title.prepend(crumbs);
    draw();
    new MutationObserver(draw).observe(h1, { childList: true, characterData: true, subtree: true });
  })();


  // ------------------------------------------------------------------ animated loading
  // The gold bar at the top (style.css: .nx-loadbar) shows while NEXORA is
  // really waiting: a request to the server is open, or a list still says
  // "Loading…". Requests pass through untouched; only their number is counted.
  (() => {
    const bar = document.createElement('div');
    bar.className = 'nx-loadbar';
    bar.setAttribute('aria-hidden', 'true');
    document.body.appendChild(bar);
    let open = 0;
    const LOADING = /^\s*Loading\b[^\n]{0,60}$/i;
    // Only placeholders on screen count (the teacher portal keeps other views hidden).
    const showing = () => [...document.querySelectorAll('.empty.is-loading, .nx-loading-text')].some(el => el.offsetParent !== null);
    const update = () => root.classList.toggle('nx-busy', open > 0 || showing());
    if (window.fetch && !window.fetch.__nxCounted) {
      const original = window.fetch;
      const counted = function (...args) {
        open++; update();
        const done = () => { open = Math.max(0, open - 1); update(); };
        let request;
        try { request = original.apply(this, args); } catch (error) { done(); throw error; }
        request.then(done, done);
        return request;
      };
      counted.__nxCounted = true;
      window.fetch = counted;
    }
    // Plain "Loading…" text gets the gold glint until the page replaces it.
    const scan = () => {
      document.querySelectorAll('.nx-loading-text').forEach(el => { if (!LOADING.test(el.textContent)) el.classList.remove('nx-loading-text'); });
      document.querySelectorAll('.empty, .muted, .note, .faint, p, td, li, .kpi-note, .row-meta').forEach(el => {
        if (el.classList.contains('is-loading')) return;
        if (el.children.length === 0 && LOADING.test(el.textContent)) el.classList.add('nx-loading-text');
      });
      update();
    };
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; scan(); });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    scan();
  })();

  // ------------------------------------------------------------------ remote controls and keyboards
  // On large screens long lists scroll inside their card. A TV remote (D-pad)
  // or keyboard can only scroll a region it can focus, so a card body that
  // overflows becomes a focus stop; one that fits is left alone.
  const markScrollable = region => {
    if (region.hasAttribute('data-nx-scroll') || !region.hasAttribute('tabindex')) {
      const scrolls = region.scrollHeight > region.clientHeight + 1 && getComputedStyle(region).overflowY !== 'visible';
      if (scrolls) {
        region.setAttribute('tabindex', '0');
        region.setAttribute('data-nx-scroll', '');
      } else if (region.hasAttribute('data-nx-scroll')) {
        region.removeAttribute('tabindex');
        region.removeAttribute('data-nx-scroll');
      }
    }
  };
  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(entries => entries.forEach(entry => markScrollable(entry.target)));
    const watch = () => document.querySelectorAll('.pane-body').forEach(region => {
      if (region.__nxWatched) return;
      region.__nxWatched = true;
      observer.observe(region);
      // Content loaded later changes scrollHeight without resizing the region.
      new MutationObserver(() => markScrollable(region)).observe(region, { childList: true, subtree: true });
    });
    watch();
    // Teacher portal views and sign-in swaps add regions after load. Batched
    // to one scan per frame so large tables re-rendering stay cheap.
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; watch(); });
    }).observe(document.body, { childList: true });
  }
})();

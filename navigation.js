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
      if (!window.matchMedia || !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        root.classList.add('theme-switching');
        clearTimeout(labelThemeToggles.timer);
        labelThemeToggles.timer = setTimeout(() => root.classList.remove('theme-switching'), 360);
      }
      apply();
    }
  });
  labelThemeToggles();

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

  // ------------------------------------------------------------------ drawer (phones only)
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
  window.NexoraNav = { close: () => setOpen(false) };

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

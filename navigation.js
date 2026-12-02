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
  }
  document.addEventListener('click', event => {
    if (!event.target.closest('#themeToggle, [data-theme-toggle]')) return;
    const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('auraway_theme', next); } catch (_) {}
    labelThemeToggles();
    // Canvas charts read their colours from CSS and redraw on this event.
    window.dispatchEvent(new CustomEvent('nexora:theme', { detail: { theme: next } }));
  });
  labelThemeToggles();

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

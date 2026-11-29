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
  const phone = () => window.matchMedia('(max-width: 767px)').matches;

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
})();

/* NEXORA portal switcher: a small "Switch portal" menu.
   It goes into #portalSwitcherSlot when the page has one (the sidebar footer,
   a top bar or a sign-in screen); otherwise it floats in the bottom-right corner.
   Put data-direction="down" on the slot when the menu should open downwards. */
(() => {
  const portals = [
    { id: 'student', label: 'Student', short: 'NEXORA', href: 'index.html' },
    { id: 'teacher', label: 'Teacher', short: 'NEXORA-T', href: 'teacher.html' },
    { id: 'parent', label: 'Parent', short: 'NEXORA-P', href: 'parent.html' },
    { id: 'principal', label: 'Principal Hub', short: 'Principal', href: 'principal.html' }
  ];

  const currentFile = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
  // The chooser page already lists the portals; the Principal Hub has its own menu.
  if (currentFile === 'portals.html' || currentFile === 'principal.html') return;
  const current = currentFile.startsWith('teacher') ? 'teacher'
    : currentFile.startsWith('parent') ? 'parent' : 'student';

  let closeOpenMenu = null;
  document.addEventListener('click', event => {
    if (closeOpenMenu && !event.target.closest('#NEXORAPortalSwitcher')) closeOpenMenu();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && closeOpenMenu) closeOpenMenu(true);
  });

  function mount() {
    if (!document.body) return;
    const slot = document.getElementById('portalSwitcherSlot');
    const existing = document.getElementById('NEXORAPortalSwitcher');
    if (existing && (!slot || slot.contains(existing))) return;
    existing?.remove();

    const root = document.createElement('div');
    root.id = 'NEXORAPortalSwitcher';
    root.className = 'switcher' + (slot ? '' : ' switcher-floating');
    if (slot?.dataset.direction) root.dataset.direction = slot.dataset.direction;
    root.innerHTML = `
      <button class="btn btn-ghost switcher-trigger" type="button" aria-expanded="false" aria-controls="NEXORAPortalSwitchMenu">Switch portal</button>
      <nav class="switcher-menu" id="NEXORAPortalSwitchMenu" aria-label="Choose a NEXORA portal" hidden>
        ${portals.map(portal => `
          <a href="${portal.href}" ${portal.id === current ? 'aria-current="page"' : ''}>
            ${portal.label}<small>${portal.short}${portal.id === current ? ' · this portal' : ''}</small>
          </a>`).join('')}
        <p>Each portal asks for its own sign-in.</p>
      </nav>`;
    (slot || document.body).appendChild(root);

    const trigger = root.querySelector('.switcher-trigger');
    const menu = root.querySelector('.switcher-menu');
    const close = refocus => {
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      closeOpenMenu = null;
      if (refocus === true) trigger.focus();
    };
    trigger.addEventListener('click', () => {
      const open = menu.hidden;
      menu.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      closeOpenMenu = open ? close : null;
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();

  // student-auth.js replaces the whole body to show its sign-in screen; mount again afterwards.
  const observer = new MutationObserver(() => mount());
  const observe = () => { if (document.body) observer.observe(document.body, { childList: true }); };
  if (document.body) observe();
  else document.addEventListener('DOMContentLoaded', observe, { once: true });
})();

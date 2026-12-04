/* NEXORA quick search (Ctrl K / ⌘K, or the search button on phones) for the
   student, teacher and parent portals. The Principal Hub has its own.

   It lists only what the signed-in page already offers: its sidebar
   sections, its quick actions and its header / sidebar buttons. Picking an
   item clicks that same link or button, so permissions and behaviour are
   exactly the page's own. Nothing is fetched; nothing new is exposed. */
(() => {
  const CSS = `
.nxp-scrim { position: fixed; inset: 0; z-index: 2000; display: grid; justify-items: center; align-items: start; padding: min(14vh, 120px) 16px 16px;
  background: rgba(8, 8, 10, .55); animation: nxp-fade var(--dur-comp, 240ms) ease both; }
.nxp { width: min(100%, 560px); max-height: min(70vh, 560px); display: flex; flex-direction: column; overflow: hidden; border-radius: 16px;
  background: var(--bg); color: var(--text); border: 1px solid var(--line-strong, var(--line)); box-shadow: var(--shadow-lg);
  animation: nxp-in var(--dur-comp, 240ms) var(--ease-spring, cubic-bezier(.16, 1, .3, 1)) both; }
.nxp-head { display: flex; align-items: center; gap: 10px; padding: 0 16px; border-bottom: 1px solid var(--line); }
.nxp-head::before { content: ""; width: 18px; height: 18px; flex: 0 0 18px; background: var(--text-3);
  -webkit-mask: var(--i-search) center / 18px 18px no-repeat; mask: var(--i-search) center / 18px 18px no-repeat; }
.nxp-head input { flex: 1; min-width: 0; height: 54px; border: 0; outline: 0; background: transparent; color: var(--text); font: inherit; font-size: 16px; box-shadow: none; padding: 0; }
.nxp-head kbd { font: 600 11px/1 var(--font, inherit); color: var(--text-3); border: 1px solid var(--line); border-radius: 6px; padding: 4px 6px; }
.nxp-list { overflow: auto; padding: 6px; overscroll-behavior: contain; }
.nxp-group { padding: 10px 10px 4px; font-size: 10.5px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; color: var(--text-3); }
.nxp-item { width: 100%; display: flex; align-items: center; gap: 12px; padding: 10px; border: 0; border-radius: 10px; background: transparent; color: var(--text);
  font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
.nxp-item small { display: block; margin-top: 1px; font-size: 12px; color: var(--text-3); }
.nxp-item[aria-selected="true"] { background: var(--accent-soft); }
.nxp-item[aria-selected="true"]::after { content: "\\21B5"; margin-left: auto; color: var(--accent); font-size: 13px; }
.nxp-empty { padding: 28px 16px; text-align: center; color: var(--text-3); font-size: 13.5px; }
.nxp-foot { display: flex; gap: 14px; padding: 9px 16px; border-top: 1px solid var(--line); font-size: 11.5px; color: var(--text-3); }
.nxp-trigger::before { content: ""; width: 18px; height: 18px; flex: 0 0 18px; background: currentColor;
  -webkit-mask: var(--i-search) center / 18px 18px no-repeat; mask: var(--i-search) center / 18px 18px no-repeat; }
.nxp-trigger { gap: 8px; --ico: var(--i-search); }
.nxp-trigger kbd { font: 600 10.5px/1 var(--font, inherit); color: var(--text-3); border: 1px solid var(--line); border-radius: 5px; padding: 3px 5px; }
@media (max-width: 767px) { .nxp-trigger { width: 38px; padding: 0; justify-content: center; font-size: 0; gap: 0; } .nxp-trigger kbd { display: none; } .nxp-foot { display: none; } }
@media (hover: none) { .nxp-head kbd { display: none; } }
@keyframes nxp-fade { from { opacity: 0; } }
@keyframes nxp-in { from { opacity: 0; transform: translateY(-8px) scale(.98); } }
@media (prefers-reduced-motion: reduce) { .nxp-scrim, .nxp { animation: none; } }`;

  // Laid out on the page (a closed phone drawer counts; a signed-out portal does not).
  const visible = el => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
  const label = el => {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('small, .nav-count, kbd').forEach(n => n.remove());
    return copy.textContent.replace(/\s+/g, ' ').trim();
  };

  // Everything the page offers right now, grouped.
  function collect() {
    const items = [];
    const seen = new Set();
    const add = (group, el, text, sub = '') => {
      if (!text || seen.has(group + text)) return;
      seen.add(group + text);
      items.push({ group, el, text, sub });
    };
    document.querySelectorAll('sidebar .nav-links a[href], .sidebar .nav-links a[href]').forEach(a => {
      if (visible(a)) add('Go to', a, label(a), a.closest('ul')?.previousElementSibling?.classList.contains('nav-label') ? a.closest('ul').previousElementSibling.textContent.trim() : '');
    });
    document.querySelectorAll('.action-list a').forEach(a => {
      if (visible(a)) add('Actions', a, label(a), a.querySelector('small')?.textContent.trim() || '');
    });
    document.querySelectorAll('.sidebar-foot button, .sidebar-foot a[href], .topbar-actions > .btn, .topbar-actions .switcher-trigger').forEach(el => {
      if (el.matches('.nxp-trigger, .nxn-bell, .nx-profile') || el.hidden) return;
      // Account buttons in the closed profile menu still count when the sidebar is shown.
      const menu = el.closest('.nx-profile-menu');
      const hiddenAncestor = el.parentElement?.closest('[hidden]');
      if (menu ? (hiddenAncestor && hiddenAncestor !== menu) || !visible(menu.closest('.sidebar-foot')) : (hiddenAncestor || !visible(el))) return;
      add('Actions', el, label(el) || el.getAttribute('aria-label') || '');
    });
    return items;
  }

  function injectStyle() {
    if (document.getElementById('nxp-style')) return;
    const style = document.createElement('style');
    style.id = 'nxp-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  let open = null;
  function show() {
    if (open || document.querySelector('.nxw, .nxp-scrim')) return;
    const items = collect();
    if (!items.length) return;
    injectStyle();
    const back = document.activeElement;
    const scrim = document.createElement('div');
    scrim.className = 'nxp-scrim';
    scrim.innerHTML = `<div class="nxp" role="dialog" aria-modal="true" aria-label="Quick search">
      <div class="nxp-head"><input type="text" role="combobox" aria-expanded="true" aria-controls="nxpList" aria-autocomplete="list" placeholder="Search sections and actions" autocomplete="off" spellcheck="false"><kbd>Esc</kbd></div>
      <div class="nxp-list" id="nxpList" role="listbox" aria-label="Results"></div>
      <div class="nxp-foot"><span>↑ ↓ to move</span><span>Enter to open</span><span>Esc to close</span></div></div>`;
    document.body.appendChild(scrim);
    const input = scrim.querySelector('input');
    const list = scrim.querySelector('.nxp-list');
    let shown = [];
    let index = 0;

    const render = () => {
      const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
      shown = items.filter(item => words.every(w => (item.text + ' ' + item.sub + ' ' + item.group).toLowerCase().includes(w)));
      index = Math.min(index, Math.max(0, shown.length - 1));
      list.replaceChildren();
      if (!shown.length) {
        const empty = document.createElement('p');
        empty.className = 'nxp-empty';
        empty.textContent = 'Nothing matches “' + input.value.trim() + '”.';
        list.appendChild(empty);
        input.removeAttribute('aria-activedescendant');
        return;
      }
      let group = '';
      shown.forEach((item, i) => {
        if (item.group !== group) {
          group = item.group;
          const heading = document.createElement('p');
          heading.className = 'nxp-group';
          heading.textContent = group;
          list.appendChild(heading);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'nxp-item';
        button.id = 'nxp-' + i;
        button.setAttribute('role', 'option');
        button.setAttribute('aria-selected', String(i === index));
        const text = document.createElement('span');
        text.textContent = item.text;
        if (item.sub) { const sub = document.createElement('small'); sub.textContent = item.sub; text.appendChild(sub); }
        button.appendChild(text);
        button.addEventListener('mousemove', () => { if (index !== i) { index = i; mark(); } });
        button.addEventListener('click', () => run(item));
        list.appendChild(button);
      });
      mark();
    };
    const mark = () => {
      list.querySelectorAll('.nxp-item').forEach((b, i) => b.setAttribute('aria-selected', String(i === index)));
      const current = list.querySelector('#nxp-' + index);
      if (current) { input.setAttribute('aria-activedescendant', current.id); current.scrollIntoView({ block: 'nearest' }); }
    };
    const close = (restore = true) => {
      document.removeEventListener('keydown', onKey, true);
      scrim.remove();
      open = null;
      if (restore && back && back.focus) back.focus();
    };
    const run = item => {
      close(false);
      window.NexoraNav?.close();
      item.el.click();
    };
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (shown.length) { index = (index + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length; mark(); }
      } else if (event.key === 'Enter' && shown[index]) { event.preventDefault(); run(shown[index]); }
      else if (event.key === 'Tab') { event.preventDefault(); input.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    scrim.addEventListener('mousedown', event => { if (event.target === scrim) close(); });
    input.addEventListener('input', () => { index = 0; render(); });
    render();
    input.focus();
    open = { close };
  }

  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
      if (!collect().length) return;
      event.preventDefault();
      open ? open.close() : show();
    }
  });

  // A search button in the header (the only way in on phones and tablets).
  function addTrigger() {
    // Pages without sections (parent portal) keep Ctrl K but need no button.
    const bar = document.querySelector('.topbar-actions');
    if (!bar || bar.querySelector('.nxp-trigger') || document.body.classList.contains('no-menu')) return;
    injectStyle();
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-ghost nxp-trigger';
    button.setAttribute('aria-label', 'Search sections and actions (Ctrl K)');
    button.innerHTML = 'Search <kbd>Ctrl K</kbd>';
    button.addEventListener('click', show);
    bar.prepend(button);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addTrigger); else addTrigger();
  // Sign-in screens drawn by scripts replace the page; add it again when the portal appears.
  [800, 2500].forEach(ms => setTimeout(addTrigger, ms));
  window.NexoraPalette = { open: show };
})();

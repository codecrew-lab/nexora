// Notification centre for messages from the principal, shared by the
// student, parent and teacher portals.
//
//   NexoraPrincipalAlerts.check(announcements, { key, onView })
//
// announcements: the list from nexora_school_content (newest first), the
// same real messages the page shows in its "From the Principal" section.
// key separates portals and accounts (e.g. 'teacher', 'student:ABC123').
//
// - A bell in the page header opens the list, newest first, with unread
//   dots, "for you" and pinned tags, and "Mark all as read".
// - A message that arrives while the page is open slides in as a short
//   notice (and a system notification if the person turned alerts on).
//   The first visit on a device only records what is already there.
// - Read state lives on this device only (localStorage), like before.
(function () {
  const store = key => 'nexora_seen_announcements:' + key;   // known on this device (existing key)
  const readStore = key => 'nexora_read_announcements:' + key; // opened in the centre
  const load = name => { try { return JSON.parse(localStorage.getItem(name) || 'null'); } catch (_) { return null; } };
  const save = (name, ids) => { try { localStorage.setItem(name, JSON.stringify(ids.slice(-300))); } catch (_) {} };
  const clean = text => String(text || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  const baseTitle = document.title.replace(/^\(\d+\)\s*/, '');
  const reduced = () => document.documentElement.classList.contains('nx-reduce-motion') || !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);

  const CSS = `
.nxn-bell { position: relative; gap: 8px; --ico: var(--i-bell); }
.nxn-bell::before { content: ""; width: 18px; height: 18px; flex: 0 0 18px; background: currentColor;
  -webkit-mask: var(--i-bell) center / 18px 18px no-repeat; mask: var(--i-bell) center / 18px 18px no-repeat; }
.nxn-count { position: absolute; top: 3px; left: 22px; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; display: grid; place-items: center;
  background: var(--accent); color: var(--accent-text, #15110a); font-size: 10.5px; font-weight: 700; line-height: 1; box-shadow: 0 0 0 2px var(--bg);
  animation: nxn-pop var(--dur-comp, 240ms) var(--ease-spring, ease) both; }
.nxn-count[hidden] { display: none; }
.nxn-panel { position: fixed; z-index: 1500; width: min(400px, calc(100vw - 24px)); max-height: min(560px, calc(100vh - 90px)); display: flex; flex-direction: column;
  border-radius: 16px; background: var(--bg); color: var(--text); border: 1px solid var(--line-strong, var(--line)); box-shadow: var(--shadow-lg); overflow: hidden;
  transform-origin: top right; animation: nxn-in var(--dur-comp, 240ms) var(--ease-spring, ease) both; }
.nxn-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--line); }
.nxn-head h2 { flex: 1; font-size: 15px; }
.nxn-head .btn { height: 30px; padding: 0 10px; font-size: 12.5px; }
.nxn-list { overflow: auto; overscroll-behavior: contain; padding: 6px; }
.nxn-item { position: relative; width: 100%; display: grid; gap: 3px; padding: 11px 12px 11px 26px; border: 0; border-radius: 11px; background: transparent; color: var(--text);
  font: inherit; text-align: left; cursor: pointer; transition: background-color var(--dur-hover, 180ms) ease; }
.nxn-item:hover, .nxn-item:focus-visible { background: var(--bg-subtle, var(--accent-soft)); }
.nxn-item.unread::before { content: ""; position: absolute; left: 11px; top: 17px; width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
.nxn-item strong { font-size: 13.5px; font-weight: 600; }
.nxn-item.unread strong { font-weight: 700; }
.nxn-item p { font-size: 12.5px; color: var(--text-2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.nxn-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 11.5px; color: var(--text-3); }
.nxn-tag { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 650; background: var(--accent-soft); color: var(--accent); }
.nxn-empty { padding: 34px 20px; text-align: center; color: var(--text-3); font-size: 13.5px; }
.nxn-empty strong { display: block; margin-bottom: 4px; color: var(--text); font-size: 14px; }
.nxn-toast { position: fixed; z-index: 1600; bottom: max(18px, env(safe-area-inset-bottom)); left: 50%; width: min(460px, calc(100vw - 24px)); display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 14px;
  border-radius: 14px; background: var(--bg); color: var(--text); border: 1px solid var(--line-strong, var(--line)); border-left: 3px solid var(--accent); box-shadow: var(--shadow-lg);
  transform: translateX(-50%); animation: nxn-drop var(--dur-page, 300ms) var(--ease-spring, ease) both; }
.nxn-toast.leaving { animation: nxn-up 200ms ease forwards; }
.nxn-toast::before { content: ""; width: 20px; height: 20px; flex: 0 0 20px; background: var(--accent);
  -webkit-mask: var(--i-megaphone) center / 20px 20px no-repeat; mask: var(--i-megaphone) center / 20px 20px no-repeat; }
.nxn-toast span { flex: 1; min-width: 0; font-size: 13.5px; font-weight: 600; }
.nxn-toast .btn { height: 32px; padding: 0 12px; font-size: 12.5px; }
@keyframes nxn-in { from { opacity: 0; transform: translateY(-6px) scale(.97); } }
@keyframes nxn-pop { from { transform: scale(.4); opacity: 0; } }
@keyframes nxn-drop { from { opacity: 0; transform: translate(-50%, 14px); } }
@keyframes nxn-up { to { opacity: 0; transform: translate(-50%, 10px); } }
@media (max-width: 767px) { .nxn-bell { width: 38px; padding: 0; justify-content: center; font-size: 0; gap: 0; } .nxn-count { left: 21px; top: 2px; } }
@media (prefers-reduced-motion: reduce) { .nxn-panel, .nxn-count, .nxn-toast, .nxn-toast.leaving { animation: none; } }`;

  let state = { key: '', list: [], onView: null };
  // School notifications this device received (sw.js keeps them in IndexedDB).
  // Student page: index.html; parent page: parent.html. Teachers get none.
  const inboxRole = /parent\.html$/.test(location.pathname) ? 'parent' : /teacher\.html$/.test(location.pathname) ? '' : 'student';
  let inbox = [];
  let lastAnnouncements = null;
  function readInbox() {
    return new Promise(resolve => {
      if (!inboxRole || !('indexedDB' in window)) return resolve([]);
      let open;
      try { open = indexedDB.open('nexora-inbox', 1); } catch (_) { return resolve([]); }
      open.onupgradeneeded = () => open.result.createObjectStore('messages', { keyPath: 'id' });
      open.onerror = () => resolve([]);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const all = db.transaction('messages', 'readonly').objectStore('messages').getAll();
          all.onsuccess = () => { db.close(); resolve(all.result.filter(m => m.role === inboxRole)); };
          all.onerror = () => { db.close(); resolve([]); };
        } catch (_) { db.close(); resolve([]); }
      };
    });
  }
  const inboxItems = () => inbox.map(m => ({ id: 'push:' + m.id, title: m.title, body: m.body, publish_at: m.received_at, fromSchool: true }));
  function reloadInbox() {
    return readInbox().then(list => { inbox = list; if (lastAnnouncements && state.key) check(lastAnnouncements, { key: state.key, onView: state.onView }); });
  }
  if (inboxRole && navigator.serviceWorker) navigator.serviceWorker.addEventListener('message', event => { if (event.data?.type === 'nexora-inbox') reloadInbox(); });
  readInbox().then(list => { inbox = list; if (list.length && lastAnnouncements && state.key) check(lastAnnouncements, { key: state.key, onView: state.onView }); });
  let bell = null;
  let panel = null;

  function injectStyle() {
    if (document.getElementById('nxn-style')) return;
    const style = document.createElement('style');
    style.id = 'nxn-style';
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  const readIds = () => load(readStore(state.key)) || [];
  const unreadItems = () => { const read = readIds(); return state.list.filter(a => !read.includes(a.id)); };
  function markRead(ids) {
    save(readStore(state.key), [...new Set(readIds().concat(ids))]);
    refresh();
  }

  function refresh() {
    const unread = unreadItems();
    const n = unread.length;
    // The daily briefing (briefing.js) mentions unread messages too.
    window.NexoraBriefing?.set('news', n ? [{ icon: 'megaphone', title: n === 1 ? '1 unread message from the Principal' : n + ' unread messages from the Principal',
      detail: unread.slice(0, 2).map(a => clean(a.title)).filter(Boolean).join(' · '), go: () => { mountBell(); if (bell) openPanel(); } }] : []);
    document.title = n ? `(${n}) ${baseTitle}` : baseTitle;
    try { if ('setAppBadge' in navigator) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {}); } catch (_) {}
    if (bell) {
      const count = bell.querySelector('.nxn-count');
      count.hidden = !n;
      count.textContent = n > 9 ? '9+' : String(n);
      bell.setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications');
    }
    if (panel) renderList();
  }

  // The bell goes in the page header, next to the other actions.
  function mountBell() {
    if (bell && bell.isConnected) return;
    const bar = document.querySelector('.topbar-actions');
    if (!bar) return;
    injectStyle();
    bell = document.createElement('button');
    bell.type = 'button';
    bell.className = 'btn btn-ghost nxn-bell';
    bell.setAttribute('aria-haspopup', 'dialog');
    bell.setAttribute('aria-expanded', 'false');
    bell.innerHTML = 'Notifications<span class="nxn-count" aria-hidden="true" hidden></span>';
    bell.addEventListener('click', () => (panel ? closePanel() : openPanel()));
    const search = bar.querySelector('.nxp-trigger');
    search ? search.after(bell) : bar.prepend(bell);
  }

  function dayText(item) {
    const when = item.publish_at || item.created_at;
    if (!when) return '';
    return window.NexoraTime ? NexoraTime.dayLabel(NexoraTime.dateOf(when)) : new Date(when).toLocaleDateString();
  }

  function renderList() {
    const list = panel.querySelector('.nxn-list');
    list.replaceChildren();
    if (!state.list.length) {
      list.innerHTML = '<div class="nxn-empty"><strong>No messages yet</strong>Messages from the principal will appear here.</div>';
      return;
    }
    const read = readIds();
    state.list.forEach(item => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'nxn-item' + (read.includes(item.id) ? '' : ' unread');
      const title = document.createElement('strong');
      title.textContent = clean(item.title) || 'Message from the principal';
      const meta = document.createElement('span');
      meta.className = 'nxn-meta';
      const tag = text => { const t = document.createElement('span'); t.className = 'nxn-tag'; t.textContent = text; return t; };
      if (item.personal) meta.append(tag('For you'));
      if (item.pinned) meta.append(tag('Pinned'));
      meta.append(document.createTextNode([item.fromSchool ? 'School notification' : 'From the Principal', dayText(item)].filter(Boolean).join(' · ')));
      row.append(title);
      if (item.body) { const body = document.createElement('p'); body.textContent = item.body; row.append(body); }
      row.append(meta);
      row.setAttribute('aria-label', (read.includes(item.id) ? '' : 'Unread. ') + title.textContent);
      row.addEventListener('click', () => { markRead([item.id]); closePanel(false); state.onView?.(item); });
      list.append(row);
    });
  }

  function place() {
    if (!panel || !bell) return;
    const box = bell.getBoundingClientRect();
    const width = panel.offsetWidth;
    panel.style.top = Math.round(box.bottom + 8) + 'px';
    panel.style.left = Math.round(Math.max(12, Math.min(box.right - width, innerWidth - width - 12))) + 'px';
  }

  function openPanel() {
    if (panel) return;
    injectStyle();
    panel = document.createElement('div');
    panel.className = 'nxn-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Notifications');
    panel.innerHTML = '<div class="nxn-head"><h2>Notifications</h2><button type="button" class="btn btn-ghost" data-all>Mark all as read</button></div><div class="nxn-list"></div>';
    panel.querySelector('[data-all]').addEventListener('click', () => markRead(state.list.map(a => a.id)));
    document.body.append(panel);
    renderList();
    place();
    bell.setAttribute('aria-expanded', 'true');
    panel.tabIndex = -1;
    panel.style.outline = "none";
    panel.focus();
    setTimeout(() => {
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', place);
    });
  }
  function closePanel(restore = true) {
    if (!panel) return;
    panel.remove();
    panel = null;
    bell?.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', place);
    if (restore) bell?.focus();
  }
  const outside = event => { if (panel && !panel.contains(event.target) && !bell.contains(event.target)) closePanel(false); };
  const onKey = event => {
    if (event.key === 'Escape') { event.preventDefault(); closePanel(); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const items = [...panel.querySelectorAll('.nxn-item')];
      const i = items.indexOf(document.activeElement);
      if (!items.length) return;
      event.preventDefault();
      items[(i + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    }
  };

  function toast(text, onView) {
    injectStyle();
    document.querySelector('.nxn-toast')?.remove();
    const box = document.createElement('div');
    box.className = 'nxn-toast';
    box.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.textContent = text;
    const view = document.createElement('button');
    view.type = 'button';
    view.className = 'btn btn-sm btn-primary';
    view.textContent = 'View';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn btn-sm btn-ghost';
    close.textContent = 'Close';
    const done = () => { if (!box.isConnected) return; box.classList.add('leaving'); setTimeout(() => box.remove(), reduced() ? 0 : 200); };
    view.onclick = () => { done(); onView?.(); };
    close.onclick = done;
    box.append(label, view, close);
    if ('Notification' in window && Notification.permission === 'default') {
      const allow = document.createElement('button');
      allow.type = 'button';
      allow.className = 'btn btn-sm btn-ghost';
      allow.textContent = 'Turn on alerts';
      allow.onclick = () => Notification.requestPermission().then(() => allow.remove()).catch(() => {});
      box.append(allow);
    }
    document.body.append(box);
    setTimeout(done, 12000);
  }

  function systemNotification(title, body, tag) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = { body: String(body || '').slice(0, 180), icon: 'pwa-icon.png', badge: 'pwa-icon.png', tag, renotify: true };
    const fallback = () => { try { new Notification(title, options); } catch (_) {} };
    if (navigator.serviceWorker?.getRegistration) {
      navigator.serviceWorker.getRegistration().then(reg => (reg ? reg.showNotification(title, options) : fallback())).catch(fallback);
    } else fallback();
  }

  function check(fromServer, { key = 'portal', onView } = {}) {
    if (!Array.isArray(fromServer)) return 0;
    lastAnnouncements = fromServer;
    // Announcements and the school notifications this device received, newest first.
    const when = a => String(a.publish_at || a.created_at || '');
    const announcements = fromServer.concat(inboxItems()).sort((a, b) => (when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : 0));
    const first = state.key !== key;
    state = { key, list: announcements.slice(0, 50), onView };
    mountBell();
    const ids = announcements.map(a => a.id);
    const seen = load(store(key));
    if (seen === null) {
      // First visit on this device: what is already there counts as read.
      save(store(key), ids);
      save(readStore(key), ids);
      refresh();
      return 0;
    }
    // Devices from before the centre existed: what they had seen counts as read.
    if (first && load(readStore(key)) === null) save(readStore(key), seen);
    const fresh = announcements.filter(a => !seen.includes(a.id));
    refresh();
    if (!fresh.length) return 0;
    save(store(key), seen.concat(fresh.map(a => a.id)));
    const latest = fresh[0];
    const title = clean(latest.title) || 'New message';
    const who = latest.fromSchool ? 'New notification' : latest.personal ? 'A message for you from the Principal' : 'New from the Principal';
    toast(fresh.length > 1 ? `${fresh.length} new messages from the Principal. Latest: ${title}` : `${who}: ${title}`, () => { markRead(fresh.map(a => a.id)); onView?.(latest); });
    if (!latest.fromSchool) systemNotification(title, latest.body, 'principal-' + latest.id); // the phone already showed school notifications
    return fresh.length;
  }

  // Re-checks every two minutes and when the page comes back into view.
  function watch(loadFn, intervalMs = 120000) {
    setInterval(() => { if (document.visibilityState === 'visible') loadFn(); }, intervalMs);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadFn(); });
  }

  window.NexoraPrincipalAlerts = { check, watch, open: () => { mountBell(); if (bell) openPanel(); } };
})();

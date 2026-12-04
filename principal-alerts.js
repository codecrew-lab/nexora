// Alerts for new messages from the principal, shared by the student, parent
// and teacher portals.
//
//   NexoraPrincipalAlerts.check(announcements, { key, onView })
//
// announcements: the list from nexora_school_content (newest first). Anything
// not seen before on this device shows a banner at the top of the page, a
// count in the tab title and, if the user turned alerts on, a system
// notification. The first visit on a device only records what is there.
// key separates portals and accounts (e.g. 'teacher', 'student:ABC123').
(function () {
  const store = key => 'nexora_seen_announcements:' + key;
  const read = key => { try { return JSON.parse(localStorage.getItem(store(key)) || 'null'); } catch (_) { return null; } };
  const write = (key, ids) => { try { localStorage.setItem(store(key), JSON.stringify(ids.slice(-300))); } catch (_) {} };
  const clean = text => String(text || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  const baseTitle = document.title;
  let unread = 0;

  function setUnread(n) {
    unread = n;
    document.title = n ? `(${n}) ${baseTitle}` : baseTitle;
    try { if ('setAppBadge' in navigator) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {}); } catch (_) {}
  }

  function button(label, onclick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-sm';
    b.textContent = label;
    b.onclick = onclick;
    return b;
  }

  function banner(text, onView) {
    let box = document.getElementById('principalBanner');
    if (!box) {
      box = document.createElement('div');
      box.id = 'principalBanner';
      box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:1000;width:max-content;max-width:calc(100vw - 32px);display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 14px;border-radius:12px;background:#2f5bea;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.25);font-weight:600;';
      document.body.append(box);
    }
    const label = document.createElement('span');
    label.textContent = '📣 ' + text;
    label.style.flex = '1 1 200px';
    const done = () => { box.remove(); setUnread(0); };
    box.replaceChildren(label, button('View', () => { done(); onView?.(); }), button('Close', done));
    if ('Notification' in window && Notification.permission === 'default') {
      const allow = button('Turn on alerts', () => Notification.requestPermission().then(() => allow.remove()).catch(() => {}));
      box.append(allow);
    }
  }

  function systemNotification(title, body, tag) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = { body: String(body || '').slice(0, 180), icon: 'pwa-icon.png', badge: 'pwa-icon.png', tag, renotify: true };
    const fallback = () => { try { new Notification(title, options); } catch (_) {} };
    if (navigator.serviceWorker?.getRegistration) {
      navigator.serviceWorker.getRegistration().then(reg => (reg ? reg.showNotification(title, options) : fallback())).catch(fallback);
    } else fallback();
  }

  function check(announcements, { key = 'portal', onView } = {}) {
    if (!Array.isArray(announcements)) return 0;
    const ids = announcements.map(a => a.id);
    const seen = read(key);
    if (seen === null) { write(key, ids); return 0; }
    const fresh = announcements.filter(a => !seen.includes(a.id));
    if (!fresh.length) return 0;
    write(key, seen.concat(fresh.map(a => a.id)));
    setUnread(unread + fresh.length);
    const latest = fresh[0];
    const title = clean(latest.title) || 'New message';
    const who = latest.personal ? 'A message for you from the Principal' : 'New from the Principal';
    banner(fresh.length > 1 ? `${fresh.length} new messages from the Principal. Latest: ${title}` : `${who}: ${title}`, onView);
    systemNotification('📣 ' + title, latest.body, 'principal-' + latest.id);
    return fresh.length;
  }

  // Re-checks every two minutes and when the page comes back into view.
  function watch(load, intervalMs = 120000) {
    setInterval(() => { if (document.visibilityState === 'visible') load(); }, intervalMs);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });
  }

  window.NexoraPrincipalAlerts = { check, watch };
})();

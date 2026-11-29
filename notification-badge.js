// Unread notifications: a count next to "Notifications" in the student menu.
// "Unread" means newer than the newest notification this device has shown on
// the Notifications page (or the parent report), remembered in localStorage.
// It is a per-device convenience; "Seen" acknowledgements for the teacher are
// stored on the server separately.
(function () {
  const key = (scope, code) => 'nexora_notif_seen_' + scope + '_' + String(code || '').toUpperCase();

  const NexoraNotifSeen = {
    get(scope, code) {
      try { return localStorage.getItem(key(scope, code)) || ''; } catch (_) { return ''; }
    },
    // Remember the newest notification shown (server time, so device clocks don't matter).
    mark(scope, code, newestIso) {
      if (!newestIso) return;
      try {
        const current = localStorage.getItem(key(scope, code)) || '';
        if (!current || newestIso > current) localStorage.setItem(key(scope, code), newestIso);
      } catch (_) { /* storage blocked: the badge just stays */ }
    },
    // Number of items newer than the last one seen.
    countNew(scope, code, items) {
      const since = NexoraNotifSeen.get(scope, code);
      return items.filter(item => !since || String(item.created_at) > since).length;
    },
    setBadge(link, count) {
      if (!link) return;
      let badge = link.querySelector('.nav-badge');
      if (!count) { badge?.remove(); link.removeAttribute('aria-label'); return; }
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'nav-badge';
        link.append(badge);
      }
      badge.textContent = count > 99 ? '99+' : String(count);
      link.setAttribute('aria-label', link.firstChild.textContent.trim() + ', ' + count + ' unread');
    },

    // A "Mark as seen" button. onSeen() saves it and resolves true on success.
    seenButton(seen, onSeen) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm btn-seen';
      const show = on => {
        button.disabled = false;
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
        button.textContent = on ? 'Seen ✓' : 'Mark as seen';
      };
      show(seen);
      button.addEventListener('click', async () => {
        if (button.getAttribute('aria-pressed') === 'true') return;
        button.disabled = true;
        button.textContent = 'Saving…';
        let ok = false;
        try { ok = await onSeen(); } catch (_) { ok = false; }
        show(ok);
        if (!ok) button.textContent = 'Try again';
      });
      return button;
    },

    // Signed-in student: which of these notifications they have marked seen.
    async studentSeenIds(ids) {
      const student = window.NEXORA_CURRENT_STUDENT;
      if (!student || !ids.length) return new Set();
      const { data, error } = await nexoraClient.from('nexora_notification_acks')
        .select('notification_id').eq('role', 'student').eq('student_id', student.id).in('notification_id', ids);
      return new Set(error ? [] : (data || []).map(row => Number(row.notification_id)));
    },

    async studentMarkSeen(id) {
      const student = window.NEXORA_CURRENT_STUDENT;
      if (!student) return false;
      const { error } = await nexoraClient.from('nexora_notification_acks')
        .insert({ notification_id: id, student_id: student.id, role: 'student' });
      return !error || error.code === '23505'; // already marked
    }
  };
  window.NexoraNotifSeen = NexoraNotifSeen;

  async function updateStudentBadge() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', updateStudentBadge, { once: true });
      return;
    }
    const student = window.NEXORA_CURRENT_STUDENT;
    const link = document.querySelector('#aurawaySidebar a[href="notifications.html"]');
    if (!student?.student_code || !link || typeof nexoraClient === 'undefined' || !nexoraClient) return;
    if (/\/notifications\.html$/.test(location.pathname)) return; // that page marks everything seen
    const since = NexoraNotifSeen.get('student', student.student_code);
    let query = nexoraClient.from('nexora_notifications').select('id,created_at').order('created_at', { ascending: false }).limit(100);
    if (since) query = query.gt('created_at', since);
    const { data, error } = await query;
    if (!error) NexoraNotifSeen.setBadge(link, (data || []).length);
  }

  if (window.NEXORA_CURRENT_STUDENT) updateStudentBadge();
  else window.addEventListener('NEXORAStudentReady', updateStudentBadge, { once: true });
})();

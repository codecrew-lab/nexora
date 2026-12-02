// Makes the Admin Hub installable as its own app ("NEXORA Admin") with an
// Install button in the sidebar. Uses the site's service worker for offline
// start-up; all data still comes live from the server.
(function () {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js?v=53', { scope: './' }).catch(() => {});
    });
  }
  let deferred = null;
  const button = () => document.getElementById('installAdminApp');
  const standalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferred = event;
    const b = button();
    if (b && !standalone()) b.hidden = false;
  });
  window.addEventListener('appinstalled', () => { deferred = null; const b = button(); if (b) b.hidden = true; });
  document.addEventListener('DOMContentLoaded', () => {
    const b = button();
    if (!b) return;
    // iPhone/iPad have no install prompt: explain Add to Home Screen instead.
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone();
    if (ios) { b.hidden = false; b.textContent = 'Install: Share → Add to Home Screen'; }
    b.addEventListener('click', async () => {
      if (!deferred) return;
      deferred.prompt();
      try { await deferred.userChoice; } catch (_) {}
      deferred = null;
      b.hidden = true;
    });
  });
})();

// Makes the Admin Hub installable as its own app ("NEXORA Admin", see
// admin.webmanifest). The shared service worker keeps the files for offline start.
(function () {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js?v=53', { updateViaCache: 'none' }).catch(() => {});
  });
})();

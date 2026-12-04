// NEXORA PWA registration and update handling.
(function () {
  // The Android apps load these files from the APK (file:///android_asset), where
  // service workers are unsupported and would only cache stale copies anyway.
  const insideAndroidApp = window.location.protocol === 'file:';

  if ('serviceWorker' in navigator && !insideAndroidApp) {
    window.addEventListener('load', async () => {
      try {
        const registration = await navigator.serviceWorker.register('./sw.js?v=59', {
          updateViaCache: 'none'
        });

        const checkForUpdate = () => {
          if (navigator.onLine) registration.update().catch(() => {});
        };

        // Check immediately and whenever the installed app returns online or
        // becomes visible again. This avoids relying only on Chrome's timer.
        checkForUpdate();
        window.addEventListener('focus', checkForUpdate);
        window.addEventListener('online', checkForUpdate);
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) checkForUpdate();
        });

        // Reload when a new version takes over so the page uses the new files.
        // Not on the very first visit: the page already has the current files, and
        // reloading would wipe whatever the person is typing (for example a sign-in).
        // If they are typing when an update arrives, wait until they leave the page.
        const hadController = Boolean(navigator.serviceWorker.controller);
        let refreshing = false;
        const reload = () => {
          if (refreshing) return;
          refreshing = true;
          window.location.reload();
        };
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController) return;
          const typing = document.activeElement?.matches?.('input, textarea, select')
            || [...document.querySelectorAll('input:not([type=hidden]), textarea')].some(field => field.value && field.defaultValue !== field.value);
          if (!typing) { reload(); return; }
          document.addEventListener('visibilitychange', () => { if (document.hidden) reload(); });
        });
      } catch (err) {
        console.warn('NEXORA service worker registration failed:', err);
      }
    });
  }

  let deferredPrompt = null;

  async function install() {
    if (!deferredPrompt) {
      alert('To install, open your browser menu (⋮ or Share) and choose "Add to Home Screen" or "Install app".');
      return false;
    }
    deferredPrompt.prompt();
    const choiceResult = await deferredPrompt.userChoice;
    deferredPrompt = null;
    return choiceResult.outcome === 'accepted';
  }

  // Pages with their own install buttons ([data-pwa-install], e.g. the
  // Principal Hub app) use those instead of the floating button.
  function ownInstallButtons() {
    const own = document.querySelectorAll('[data-pwa-install]');
    own.forEach(button => {
      button.hidden = false;
      if (button.dataset.pwaWired) return;
      button.dataset.pwaWired = '1';
      button.addEventListener('click', async () => {
        if (await install()) document.querySelectorAll('[data-pwa-install]').forEach(b => { b.hidden = true; });
      });
    });
    return own.length > 0;
  }

  // iPhone and iPad never offer an install prompt: show the buttons with instructions.
  const standalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && !standalone()) {
    const showIos = () => document.querySelectorAll('[data-pwa-install]').forEach(button => {
      button.hidden = false;
      if (button.dataset.pwaWired) return;
      button.dataset.pwaWired = '1';
      button.addEventListener('click', () => alert('To install: tap the Share button, then "Add to Home Screen".'));
    });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showIos, { once: true }); else showIos();
  }

  function createInstallButton() {
    if (ownInstallButtons()) return;
    if (document.getElementById('pwaInstallBtn')) return;

    const btn = document.createElement('button');
    btn.id = 'pwaInstallBtn';
    btn.className = 'btn pwa-install-btn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Install the NEXORA app');
    btn.textContent = 'Install app';

    btn.addEventListener('click', async () => {
      if (await install()) btn.style.display = 'none';
    });

    const headerBar = document.querySelector('.topbar-actions') || document.querySelector('.header-bar');
    if (headerBar) {
      headerBar.prepend(btn);
    } else {
      const floatWrap = document.createElement('div');
      floatWrap.style.cssText = 'position:fixed;bottom:64px;right:14px;z-index:50;';
      floatWrap.appendChild(btn);
      document.body.appendChild(floatWrap);
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    createInstallButton();
  });

  window.addEventListener('appinstalled', () => {
    console.log('NEXORA PWA installed successfully!');
    const btn = document.getElementById('pwaInstallBtn');
    if (btn) btn.style.display = 'none';
    document.querySelectorAll('[data-pwa-install]').forEach(b => { b.hidden = true; });
  });

  if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true) {
    const btn = document.getElementById('pwaInstallBtn');
    if (btn) btn.style.display = 'none';
  }
})();

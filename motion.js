/* NEXORA motion: the moments that make the portals feel alive.
   Loaded (deferred) by every portal page and the Principal Hub.

   - Theme switch: the new theme spreads in a circle from the button that was
     pressed (View Transitions API; a plain cross-fade elsewhere).
   - Numbers in summary cards count up to their value when they appear or change.

   Only transform, opacity and clip-path animate. Nothing runs when the person
   asks for reduced motion. No content is changed: a counting number always
   ends on exactly the text the page wrote. */
(() => {
  const reduced = () => document.documentElement.classList.contains('nx-reduce-motion') || !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);

  // ------------------------------------------------------------------ theme reveal
  // apply() changes the theme. Returns true when it ran inside a reveal.
  function themeSwap(event, apply) {
    if (reduced() || typeof document.startViewTransition !== 'function') return false;
    const target = event && event.target && event.target.closest ? event.target.closest('button, a') : null;
    const box = target ? target.getBoundingClientRect() : null;
    const x = box ? box.left + box.width / 2 : innerWidth / 2;
    const y = box ? box.top + box.height / 2 : 0;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const root = document.documentElement;
    root.classList.add('nx-theme-reveal');
    let transition;
    try { transition = document.startViewTransition(apply); }
    catch (_) { root.classList.remove('nx-theme-reveal'); return false; }
    transition.ready.then(() => {
      root.animate({ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 520, easing: 'cubic-bezier(.65, 0, .35, 1)', pseudoElement: '::view-transition-new(root)' });
    }).catch(() => {});
    transition.finished.finally(() => root.classList.remove('nx-theme-reveal'));
    return true;
  }

  // ------------------------------------------------------------------ counting numbers
  const NUMBER = /^(\D*?)(-?\d[\d,]*(?:\.\d+)?)(\D*)$/;
  const SELECTOR = '.kpi-value, .stat .value, [data-count-up]';
  const running = new WeakMap();
  const ownText = new WeakMap(); // the text this file last wrote into each number

  function parse(text) {
    const m = NUMBER.exec(String(text || '').trim());
    if (!m) return null;
    const raw = m[2];
    return { prefix: m[1], value: Number(raw.replace(/,/g, '')), decimals: (raw.split('.')[1] || '').length, grouped: raw.includes(','), suffix: m[3] };
  }
  function format(n, p) {
    const fixed = n.toFixed(p.decimals);
    if (!p.grouped) return p.prefix + fixed + p.suffix;
    const [whole, frac] = fixed.split('.');
    return p.prefix + Number(whole).toLocaleString('en-IN') + (frac ? '.' + frac : '') + p.suffix;
  }
  function countUp(el, fromText) {
    // Only plain text values (a value with markup inside is left as it is).
    if (el.children.length || !el.isConnected) return;
    const finalText = el.textContent;
    const to = parse(finalText);
    if (!to || !isFinite(to.value) || Math.abs(to.value) < 2 && to.decimals === 0) return;
    const from = parse(fromText);
    const start = from && isFinite(from.value) ? from.value : 0;
    if (start === to.value) return;
    const prev = running.get(el);
    if (prev) cancelAnimationFrame(prev);
    const duration = Math.min(900, 420 + Math.log10(Math.abs(to.value - start) + 1) * 140);
    const t0 = performance.now();
    const step = now => {
      const t = Math.max(0, Math.min(1, (now - t0) / duration));
      const eased = 1 - Math.pow(1 - t, 4);
      const text = t < 1 ? format(start + (to.value - start) * eased, to) : finalText;
      ownText.set(el, text);
      el.textContent = text;
      if (t < 1) running.set(el, requestAnimationFrame(step));
      else running.delete(el);
    };
    running.set(el, requestAnimationFrame(step));
  }

  const lastText = new WeakMap();
  function seen(el) { lastText.set(el, el.textContent); }

  if ('MutationObserver' in window) {
    new MutationObserver(records => {
      if (reduced()) return;
      const touched = new Set();
      records.forEach(record => {
        const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        const owner = node && node.closest ? node.closest(SELECTOR) : null;
        if (owner) touched.add(owner);
        record.addedNodes.forEach(added => {
          if (added.nodeType !== 1) return;
          if (added.matches(SELECTOR)) touched.add(added);
          added.querySelectorAll && added.querySelectorAll(SELECTOR).forEach(el => touched.add(el));
        });
      });
      touched.forEach(el => {
        const before = lastText.has(el) ? lastText.get(el) : '';
        if (before === el.textContent || (running.has(el) && ownText.get(el) === el.textContent)) return;
        const prev = running.get(el);
        if (prev) { cancelAnimationFrame(prev); running.delete(el); }
        seen(el);
        countUp(el, before);
      });
    }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    const scan = () => document.querySelectorAll(SELECTOR).forEach(seen);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan); else scan();
  }

  window.NexoraMotion = { themeSwap, reduced };
})();

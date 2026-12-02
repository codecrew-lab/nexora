/* NEXORA Admin Hub theme, applied before the page draws (no flash).
   Light, dark or adaptive (follows the device). A file rather than an inline
   script so the page's Content-Security-Policy can forbid inline scripts. */
(function () {
  var mode = 'auto';
  try { mode = localStorage.getItem('nexora_admin_theme') || 'auto'; } catch (e) {}
  if (mode !== 'light' && mode !== 'dark') mode = 'auto';
  var dark = mode === 'dark' || (mode === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme-mode', mode);
})();

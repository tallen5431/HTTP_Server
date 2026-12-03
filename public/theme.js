// Light or dark: follows the phone/computer setting unless Settings says
// otherwise ('auto' | 'light' | 'dark', remembered per browser). Loaded in
// <head> before the stylesheet applies, so the page never flashes the wrong
// theme.
(function () {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  function stored() {
    try { return localStorage.getItem('theme') || 'auto'; } catch (_) { return 'auto'; }
  }
  function apply() {
    const choice = stored();
    const dark = choice === 'dark' || (choice === 'auto' && media.matches);
    document.documentElement.classList.toggle('dark', dark);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#1b1f3a' : '#667eea');
  }
  window.setTheme = function (choice) {
    try {
      if (choice === 'auto') localStorage.removeItem('theme');
      else localStorage.setItem('theme', choice);
    } catch (_) { /* not remembered */ }
    apply();
  };
  window.getTheme = stored;
  if (media.addEventListener) media.addEventListener('change', apply);
  apply();
  document.addEventListener('DOMContentLoaded', apply);
})();

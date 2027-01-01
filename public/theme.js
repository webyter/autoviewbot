'use strict';

(function () {
  var STORAGE_KEY = 'av_theme';
  var THEME_COLORS = { light: '#f4f7f5', dark: '#090e12' };

  function readTheme() {
    try {
      var saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {}
    return 'light';
  }

  function applyTheme(theme) {
    var next = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[next]);
    document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
      btn.setAttribute('aria-pressed', String(next === 'dark'));
      btn.setAttribute('aria-label', next === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      btn.title = next === 'dark' ? 'Light mode' : 'Dark mode';
    });
    return next;
  }

  function toggleTheme() {
    var current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    var next = applyTheme(current === 'dark' ? 'light' : 'dark');
    try { localStorage.setItem(STORAGE_KEY, next); } catch {}
  }

  applyTheme(readTheme());

  document.addEventListener('DOMContentLoaded', function () {
    applyTheme(document.documentElement.dataset.theme);
    document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
      btn.addEventListener('click', toggleTheme);
    });
  });

  window.avTheme = { apply: applyTheme, toggle: toggleTheme, current: readTheme };
})();

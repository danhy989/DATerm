(function (root) {
  'use strict';
  const key = 'daterm.appearance';
  const modes = ['system', 'light', 'dark'];
  const element = root.document.documentElement;
  const systemPrefersLight = root.matchMedia('(prefers-color-scheme: light)');
  let mode = 'system';
  try {
    const saved = root.localStorage.getItem(key);
    if (modes.includes(saved)) mode = saved;
  } catch { /* Storage may be unavailable. */ }

  function apply() {
    const theme = mode === 'system' ? (systemPrefersLight.matches ? 'light' : 'dark') : mode;
    if (element.dataset.appearance === theme) return;
    element.dataset.appearance = theme;
    element.dispatchEvent(new Event('appearancechange'));
  }

  root.DATermAppearance = {
    get mode() { return mode; },
    get isDark() { return element.dataset.appearance === 'dark'; },
    setMode(value) {
      if (!modes.includes(value)) return;
      mode = value;
      apply();
      try { root.localStorage.setItem(key, mode); } catch { /* Keep the in-memory preference. */ }
    },
  };
  systemPrefersLight.addEventListener('change', apply);
  apply();
})(globalThis);

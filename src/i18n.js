/* Application text only. User names, paths and terminal output are never translated. */
(function (root) {
  'use strict';
  const languages = ['vi', 'en', 'ja'];
  let language;
  try { language = root.localStorage?.getItem('daterm.language'); } catch { /* Storage may be unavailable. */ }
  if (!languages.includes(language)) language = root.navigator?.language?.split('-')[0];
  if (!languages.includes(language)) language = 'en';
  let catalogs = { vi: {} };
  const api = {
    get language() { return language; },
    async load() {
      const entries = await Promise.all(languages.map(async code => {
        const response = await fetch(`locales/${code}.json`);
        if (!response.ok) throw new Error(`Cannot load language: ${code}`);
        return [code, await response.json()];
      }));
      catalogs = { vi: {}, ...Object.fromEntries(entries) };
    },
    setLanguage(code) {
      if (!languages.includes(code)) throw new Error('Unsupported language');
      language = code;
      try { root.localStorage?.setItem('daterm.language', code); } catch { /* Keep the in-memory preference. */ }
    },
    t(key, values = {}) {
      const text = catalogs[language]?.[key] ?? key;
      return text.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match);
    },
    error(message) {
      if (catalogs[language]?.[message]) return api.t(message);
      for (const catalog of Object.values(catalogs)) {
        const source = Object.keys(catalog).find(key => catalog[key] === message);
        if (source) return api.t(source);
      }
      for (const key of Object.keys(catalogs[language] || {}).filter(key => key.includes('{'))) {
        const names = [];
        const pattern = key.split(/(\{\w+\})/g).map(part => {
          if (/^\{\w+\}$/.test(part)) { names.push(part.slice(1, -1)); return '([\\s\\S]+?)'; }
          return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }).join('');
        const match = message.match(new RegExp(`^${pattern}$`));
        if (match) return api.t(key, Object.fromEntries(names.map((name, index) => [name, match[index + 1]])));
      }
      // Native errors sometimes append an OS message or a path after a fixed prefix.
      const prefix = Object.keys(catalogs[language] || {}).filter(key => !key.includes('{') && message.startsWith(`${key}:`)).sort((a, b) => b.length - a.length)[0];
      return prefix ? api.t(prefix) + message.slice(prefix.length) : message;
    },
    apply(document) {
      document.documentElement.lang = language;
      for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = api.t(element.dataset.i18n);
      for (const attribute of ['placeholder', 'title', 'aria-label']) {
        for (const element of document.querySelectorAll(`[data-i18n-${attribute}]`)) element.setAttribute(attribute, api.t(element.getAttribute(`data-i18n-${attribute}`)));
      }
    },
  };
  root.DATermI18n = api;
})(globalThis);

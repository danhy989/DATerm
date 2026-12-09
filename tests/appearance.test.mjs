import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../src/appearance.js', import.meta.url), 'utf8');

function start(storage, prefersLight) {
  const element = Object.assign(new EventTarget(), { dataset: {} });
  const media = Object.assign(new EventTarget(), { matches: prefersLight });
  const changes = [];
  element.addEventListener('appearancechange', () => changes.push(element.dataset.appearance));
  const context = { document: { documentElement: element }, localStorage: storage, matchMedia: () => media, Event };
  runInNewContext(script, context);
  return {
    appearance: context.DATermAppearance,
    changes,
    changeSystem(light) {
      media.matches = light;
      media.dispatchEvent(new Event('change'));
    },
  };
}

test('app appearance restores the manual choice and follows system changes when selected', () => {
  const prefs = new Map([['daterm.appearance', 'invalid']]);
  const storage = { getItem: key => prefs.get(key), setItem: (key, value) => prefs.set(key, value) };
  const { appearance, changes, changeSystem } = start(storage, true);
  assert.equal(appearance.mode, 'system');
  assert.equal(appearance.isDark, false);

  appearance.setMode('dark');
  changeSystem(false);
  changeSystem(true);
  assert.deepEqual(changes, ['light', 'dark']);
  assert.equal(start(storage, true).appearance.isDark, true);

  appearance.setMode('system');
  changeSystem(false);
  assert.deepEqual(changes, ['light', 'dark', 'light', 'dark']);
  assert.equal(start(storage, true).appearance.isDark, false);
});

test('appearance can change when local storage is unavailable', () => {
  const { appearance } = start(undefined, false);
  assert.equal(appearance.mode, 'system');
  appearance.setMode('light');
  assert.equal(appearance.mode, 'light');
  assert.equal(appearance.isDark, false);
});

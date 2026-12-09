import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('vendored terminal assets and notices are unchanged upstream npm files', async () => {
  for (const [source, vendored] of [
    ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
    ['@xterm/xterm/css/xterm.css', 'xterm.css'],
    ['@xterm/xterm/LICENSE', 'xterm.LICENSE'],
    ['@xterm/addon-search/lib/addon-search.js', 'addon-search.js'],
  ['@xterm/addon-search/LICENSE', 'addon-search.LICENSE'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
    ['@xterm/addon-fit/LICENSE', 'addon-fit.LICENSE'],
  ]) {
    const upstream = await readFile(new URL(`../node_modules/${source}`, import.meta.url));
    const actual = await readFile(new URL(`../src/vendor/${vendored}`, import.meta.url));
    assert.ok(actual.equals(upstream), `${vendored} differs from locked upstream package`);
  }
});

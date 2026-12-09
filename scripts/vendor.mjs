import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('src/vendor', { recursive: true });
for (const [source, destination] of [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/xterm/LICENSE', 'xterm.LICENSE'],
  ['@xterm/addon-search/lib/addon-search.js', 'addon-search.js'],
  ['@xterm/addon-search/LICENSE', 'addon-search.LICENSE'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
  ['@xterm/addon-fit/LICENSE', 'addon-fit.LICENSE'],
]) await copyFile(`node_modules/${source}`, `src/vendor/${destination}`);

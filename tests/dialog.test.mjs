import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const start = app.indexOf('function utilityDialog(');
const production = app.slice(start, app.indexOf('\n}', start) + 2);
function fixture() {
  const listeners = [], elements = [], closeEvents = [];
  const element = (tag, className, text) => {
    const result = { tag, className, text, children: [], value: '', setAttribute() {}, focus() {}, addEventListener() {}, append(...children) { this.children.push(...children); } };
    elements.push(result); return result;
  };
  const dialog = {
    children: [], open: false, replaceChildren() { this.children = []; }, append(...children) { this.children.push(...children); },
    showModal() { assert.equal(this.open, false); this.open = true; },
    close() { if (!this.open) return; this.open = false; closeEvents.push(() => { const pending = listeners.splice(0); for (const listener of pending) listener(); }); },
    addEventListener(name, callback, options) { assert.equal(name, 'close'); assert.equal(options.once, true); listeners.push(callback); },
  };
  const context = vm.createContext({ $: () => dialog, node: element, document: { createElement: tag => element(tag) }, t: key => key,
    button: (text, className, action) => Object.assign(element('button', className, text), { click: action }),
  });
  vm.runInContext(production, context);
  return { context, dialog, elements, flushClose() { assert.ok(closeEvents.length); closeEvents.shift()(); }, accept() { dialog.children.at(-1).children.at(-1).click(); } };
}
test('acceptance waits for the old close event before a workflow opens its next dialog', async () => {
  const f = fixture(); let phase = 0;
  const flow = (async () => {
    assert.equal(await f.context.utilityDialog('first', ''), true); phase = 1;
    assert.equal(await f.context.utilityDialog('second', ''), true); phase = 2;
  })();
  f.accept(); await Promise.resolve(); assert.equal(phase, 0); assert.equal(f.dialog.open, false);
  f.flushClose(); await new Promise(resolve => setImmediate(resolve)); assert.equal(phase, 1); assert.equal(f.dialog.open, true);
  f.accept(); f.flushClose(); await flow; assert.equal(phase, 2);
});
test('cancel resolves null and secret input is cleared for both accept and cancel', async () => {
  for (const accepted of [false,true]) {
    const f = fixture(); const result = f.context.utilityDialog('sign-in', '', { input: 'fixture-secret', secret: true });
    const input = f.elements.find(entry => entry.tag === 'input');
    if (accepted) f.accept(); else f.dialog.close();
    f.flushClose(); assert.equal(await result, accepted ? 'fixture-secret' : null); assert.equal(input.value, '');
  }
});
test('dialogs with checkbox content validate before closing even without a text input', async () => {
  const f = fixture(); let selected = false;
  const result = f.context.utilityDialog('Import', '', { validate: () => selected ? '' : 'Select at least one' });
  f.accept(); assert.equal(f.dialog.open, true); assert.equal(f.dialog.children.at(-2).textContent, 'Select at least one');
  selected = true; f.accept(); f.flushClose(); assert.equal(await result, true);
});

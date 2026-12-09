import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('../src/remote-editor.js', import.meta.url), 'utf8');
function fixture({ readError = null } = {}) {
  const elements = [], calls = [];
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.events = new Map(); this.value = ''; this.disabled = false; this.className = ''; this.classList = { add: value => this.className += ` ${value}`, remove: value => this.className = this.className.replaceAll(value, '') }; elements.push(this); }
    setAttribute() {} append(...children) { this.children.push(...children); }
    addEventListener(type, callback) { this.events.set(type, callback); }
    click() { return this.disabled ? undefined : this.events.get('click')?.({}); }
    showModal() { this.open = true; } close() { this.open = false; } remove() { this.removed = true; }
    focus() { this.focused = true; }
    change(value) { this.value = value; this.events.get('input')?.(); }
  }
  const document = { createElement: tag => new Element(tag), body: new Element('body'), querySelector: () => elements.find(entry => entry.tag === 'dialog' && entry.open) };
  const session = { id: 'ssh', running: true }; let saved = 0;
  const file = { path: '/日本語/<config>.txt', content: '\ufeffold\r\nsecond\r\n', attributes: { mode: 0o100640 } };
  let save = async payload => ({ ...payload.expected, content: payload.content });
  const context = vm.createContext({}); vm.runInContext(source, context);
  const request = async (action, payload) => {
    calls.push({ action, payload });
    if (action === 'sftpReadText') { if (readError) throw new Error(readError); return file; }
    if (action === 'sftpSaveText') return save(payload);
    return true;
  };
  const editor = context.DATermRemoteEditor.create({ document, request, t: key => key, errorText: text => text, alive: owner => owner === session && owner.running, onSaved: () => saved++ });
  const button = text => elements.find(entry => entry.tag === 'button' && entry.textContent === text);
  return { context, editor, session, calls, file, elements, button, get input() { return elements.find(entry => entry.tag === 'textarea'); }, get saved() { return saved; }, setSave: value => { save = value; } };
}
test('UTF-8 BOM and CRLF round-trip while editing uses normalized newlines', async () => {
  const f = fixture(); await f.editor.open(f.session, '/日本語', '<config>.txt');
  assert.equal(f.input.value, 'old\nsecond\n');
  f.input.change('new 日本語 Việt\n');
  await f.button('Lưu lên server').click();
  const call = f.calls.find(call => call.action === 'sftpSaveText');
  assert.equal(call.payload.id, 'ssh'); assert.equal(call.payload.expected, f.file);
  assert.equal(call.payload.content, '\ufeffnew 日本語 Việt\r\n');
  assert.equal(f.input.value, 'new 日本語 Việt\n'); assert.equal(f.button('Lưu lên server').disabled, true);
  assert.equal(f.saved, 1); assert.ok(f.elements.some(entry => entry.textContent === '/日本語/<config>.txt'));
});
test('failed or conflicting saves retain the draft and revision; copy works after disconnect', async () => {
  const f = fixture(); await f.editor.open(f.session, '/', 'file'); f.input.change('draft\n');
  f.setSave(async () => { throw new Error('remote changed'); }); await f.button('Lưu lên server').click();
  assert.equal(f.input.value, 'draft\n'); assert.equal(f.saved, 0);
  assert.equal(f.calls.at(-1).payload.expected, f.file);
  f.session.running = false;
  await f.button('Lưu lên server').click();
  assert.equal(f.calls.filter(call => call.action === 'sftpSaveText').length, 1);
  await f.button('Copy bản nháp').click(); assert.equal(f.calls.at(-1).action, 'clipboard');
  assert.equal(f.calls.at(-1).payload.text, '\ufeffdraft\r\n');
  f.button('Đóng').click(); assert.equal(f.elements.find(entry => entry.tag === 'dialog').open, true);
  await f.button('Bỏ thay đổi và đóng').click();
  assert.equal(f.calls.at(-1).action, 'sftpCloseText'); assert.equal(f.elements.find(entry => entry.tag === 'dialog').removed, true);
});
test('typing during an asynchronous save stays dirty against the committed version', async () => {
  const f = fixture(); await f.editor.open(f.session, '/', 'file'); f.input.change('first\n');
  let complete; f.setSave(payload => new Promise(resolve => { complete = () => resolve({ ...payload.expected, content: payload.content }); }));
  const pending = f.button('Lưu lên server').click(); f.input.change('second\n');
  assert.equal(f.button('Đóng').disabled, true); complete(); await pending;
  assert.equal(f.input.value, 'second\n'); assert.equal(f.button('Lưu lên server').disabled, false);
  assert.equal(f.elements.find(entry => entry.tag === 'h2').textContent, 'Sửa file trên server *');
});
test('loading errors allow closing, and a second editor cannot replace an existing draft', async () => {
  const f = fixture({ readError: 'binary unsupported' }); await f.editor.open(f.session, '/', 'file');
  assert.equal(f.input.disabled, true); assert.equal(f.button('Lưu lên server').disabled, true);
  await f.editor.open(f.session, '/', 'other'); assert.equal(f.calls.length, 1);
  await f.button('Đóng').click(); assert.equal(f.calls.at(-1).action, 'sftpCloseText');
});
test('LF files and an empty file keep their encoding without adding a BOM or final newline', async () => {
  const f = fixture(); const Draft = f.context.DATermRemoteEditor.Draft;
  for (const content of ['', 'one\ntwo', '日本語 Việt']) {
    const draft = new Draft({ content }); assert.equal(draft.dirty, false); assert.equal(draft.content, content);
    draft.value = 'changed'; assert.equal(draft.content, 'changed');
  }
});

test('normal quit cannot discard an open editor after all terminal processes ended', async () => {
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  const start = app.indexOf('let exitDialogOpen = false;');
  const end = app.indexOf('\n};', start) + 3;
  let open = true; const calls = [], messages = [];
  const context = vm.createContext({ window: {}, state: { sessions: new Map(), uploads: new Map() }, document: { querySelector: () => open ? {} : null }, request: async action => calls.push(action), toast: message => messages.push(message), t: key => key });
  vm.runInContext(app.slice(start, end), context);
  await context.window.requestAppExit();
  assert.equal(calls.length, 0); assert.equal(messages.length, 1);
  open = false; await context.window.requestAppExit(); assert.deepEqual(calls, ['quit']);
});

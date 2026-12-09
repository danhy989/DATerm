import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const core = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const workspace = await readFile(new URL('../src/workspace.js', import.meta.url), 'utf8');
const ctx = vm.createContext({}); vm.runInContext(core + workspace, ctx);
const plain = value => JSON.parse(JSON.stringify(value));
function extract(name) { const start = app.indexOf(`function ${name}(`); return app.slice(start, app.indexOf('\n}', start) + 2); }

test('quick connect parses endpoints without treating input as shell commands, passwords or SSH options', () => {
  assert.deepEqual(plain(ctx.DATermCore.quickConnect(' ssh://demo@example.com:2222 ')), { name: 'demo@example.com', hostname: 'example.com', username: 'demo', port: 2222, group: '', authMethod: 'password', keyPath: '', note: '' });
  assert.equal(ctx.DATermCore.quickConnect('root@[2001:db8::1]:22').hostname, '2001:db8::1');
  assert.equal(ctx.DATermCore.quickConnect('example.com').username, '');
  for (const input of ['user:secret@host', '-oProxyCommand=evil', 'demo@host;whoami', 'demo@host/path', 'demo@host?command=foo', 'demo@host:0', 'demo@host:65536', 'demo@2001:db8::1', 'demo@host\nls', 'ftp://host']) assert.throws(() => ctx.DATermCore.quickConnect(input), /Nhập/);
});

test('temporary sessions carry validated profile snapshots across reconnect and SFTP and never enter recent/workspace', async () => {
  const host = { id: 'temporary', name: 'Temp', hostname: 'example.com', username: 'demo', authMethod: 'password', port: 22 };
  const state = { hosts: [], sessions: new Map(), active: 'home' }, calls = [], recent = [];
  const context = vm.createContext({ state, crypto: { randomUUID: () => `session-${calls.length}` }, sessionSequence: 0, sessionTitle: () => 'Temp', t: value => value,
    createTerminal: session => { session.term = { write() {}, focus() {}, cols: 80, rows: 24 }; }, activateSession: id => { state.active = id; },
    request: async (kind, payload) => { calls.push({ kind, payload }); return true; }, catalog: { opened: id => recent.push(id) }, saveCatalog() {}, renderSidebar() {}, updateStatus() {}, renderTabs() {}, renderTerminalToolbar() {}, toast(message) { throw Error(message); },
  });
  vm.runInContext(core + '\nconst core = DATermCore;\n' + extract('sessionHost') + '\nasync ' + extract('openSession'), context);
  const first = await context.openSession('connect', host.id, { temporaryHost: host });
  await context.openSession('connect', host.id); await context.openSession('sftp', host.id);
  assert.equal(first.temporary, true); assert.equal(state.hosts.length, 0); assert.equal(recent.length, 0);
  for (const { payload } of calls) assert.deepEqual(plain(payload.temporaryHost), host);
  const saved = ctx.DATermWorkspace.snapshot(state.sessions, { size: 1, slots: [first.id] }, first.id);
  assert.equal(saved.sessions.length, 0); assert.doesNotMatch(JSON.stringify(saved), /Temp|temporary|example/);
  state.sessions.clear(); assert.equal(context.sessionHost(host.id), undefined);
});

test('quick form can choose a saved profile or temporary connection without submitting secrets to saveHost', async () => {
  const start = app.indexOf("$('#host-form').addEventListener('submit'"), end = app.indexOf('\n});', start) + 4, production = app.slice(start, end);
  for (const save of [false, true]) {
    const values = { name: 'Fixture', group: '', hostname: 'example.com', username: 'demo', authMethod: 'password', port: '22', keyPath: '', note: '', jumpHostID: '' }, state = { hosts: [], editingID: null }, calls = [], opens = [];
    let submit;
    const controls = { '#host-form': { addEventListener: (_, action) => { submit = action; }, querySelector: () => ({ disabled: false }) }, '#quick-save': { checked: save }, '#host-dialog': { close() {} }, '#host-form-error': {} };
    const context = vm.createContext({ state, quickConnecting: true, $: selector => controls[selector], FormData: class { *[Symbol.iterator]() { yield* Object.entries(values); } },
      crypto: { randomUUID: () => 'generated' }, readHostSshOptions: () => ({}), t: value => value, renderHome() {}, renderSidebar() {}, showHost() {}, toast() {},
      request: async (action, payload) => { calls.push({ action, payload }); return [payload.host]; }, openSession: async (...args) => opens.push(args),
    });
    vm.runInContext(core + '\nconst core = DATermCore;\n' + production, context); await submit({ preventDefault() {}, currentTarget: controls['#host-form'] });
    assert.equal(calls.length, save ? 1 : 0); assert.equal(opens.length, 1); assert.equal(opens[0][0], 'connect');
    assert.equal(Boolean(opens[0][2].temporaryHost), !save); assert.equal(state.hosts.length, save ? 1 : 0);
    assert.ok(!JSON.stringify(calls).includes('passwordValue'));
  }
});

test('temporary password prompts display the one-time notice and cannot request remembering', async () => {
  const state = { hosts: [], uploads: new Map(), sessions: new Map([['ssh', { id: 'ssh', hostID: 'temp', host: { username: 'demo', hostname: 'example.com', port: 22 }, running: true }]]) }, dialogs = [], answers = [];
  const node = (tag, className, textContent) => ({ tag, textContent, children: [], append(...children) { this.children.push(...children); } });
  const context = vm.createContext({ state, node, interruptMacros() {}, activateSession() {}, toast(message) { throw Error(message); }, t: key => key,
    document: { querySelector: () => null, createElement: tag => node(tag), createTextNode: text => node('text', '', text) },
    utilityDialog: async (...args) => { dialogs.push(args); return 'fixture-only'; }, request: async (action, payload) => { answers.push({ action, payload }); },
  });
  vm.runInContext('let authenticationQueue = Promise.resolve(), authenticationSession = null;\n' + extract('queueAuthentication'), context);
  context.queueAuthentication({ id: 'ssh', requestID: 'auth', password: true, canRemember: false, prompt: 'Password:' });
  await vm.runInContext('authenticationQueue', context);
  assert.match(dialogs[0][1], /^demo@example.com:22/);
  assert.ok(!dialogs[0][2].content.children.some(child => child.tag === 'label'));
  assert.ok(dialogs[0][2].content.children.some(child => child.textContent.includes('Phiên tạm')));
  assert.equal(answers[0].payload.answer.remember, false);
});

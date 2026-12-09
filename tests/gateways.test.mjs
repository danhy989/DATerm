import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
function core() { const context = vm.createContext({}); vm.runInContext(source, context); return context.DATermCore; }
test('gateway routes preserve outermost-first order without mutating saved profiles', () => {
  const hosts = [{ id: 'target', jumpHostID: 'middle' }, { id: 'outer' }, { id: 'middle', jumpHostID: 'outer' }];
  const before = JSON.stringify(hosts);
  assert.deepEqual(Array.from(core().hostRoute(hosts, 'target'), host => host.id), ['outer', 'middle', 'target']);
  assert.equal(JSON.stringify(hosts), before);
  assert.deepEqual(Array.from(core().hostRoute(hosts, 'outer'), host => host.id), ['outer']);
});
test('gateway graph rejects missing dependencies, self references, cycles and more than eight hops', () => {
  const api = core();
  assert.throws(() => api.hostRoute([], 'target'), /Không tìm thấy server/);
  assert.throws(() => api.hostRoute([{ id: 'a', jumpHostID: 'missing' }], 'a'), /Không tìm thấy SSH gateway/);
  assert.throws(() => api.hostRoute([{ id: 'a', jumpHostID: 'a' }], 'a'), /vòng lặp/);
  assert.throws(() => api.hostRoute([{ id: 'a', jumpHostID: 'b' }, { id: 'b', jumpHostID: 'a' }], 'a'), /vòng lặp/);
  const chain = Array.from({ length: 10 }, (_, index) => ({ id: String(index), ...(index ? { jumpHostID: String(index - 1) } : {}) }));
  assert.equal(api.hostRoute(chain, '8').length, 9);
  assert.throws(() => api.hostRoute(chain, '9'), /tối đa 8/);
});

const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
test('server editor excludes itself and descendants but preserves valid selected gateways', () => {
  const hosts = [{ id: 'outer', name: 'Outer' }, { id: 'middle', name: 'Middle', jumpHostID: 'outer' }, { id: 'target', name: 'Target', jumpHostID: 'middle' }];
  const elements = new Map(['name', 'group', 'hostname', 'port', 'username', 'keyPath', 'note', 'jumpHostID'].map(key => [key, { value: '', focus() {}, children: [], append(child) { this.children.push(child); }, replaceChildren() { this.children = []; } }]));
  const form = { reset() { for (const field of elements.values()) field.value = ''; }, elements: { namedItem: name => elements.get(name) } };
  const controls = { '#quick-save-option': { classList: { add() {} } }, '#host-submit': {}, '#host-intro': {}, '#host-form': form, '#host-dialog-title': {}, '#host-form-error': {}, '#host-dialog': { showModal() {} }, '#group-options': { replaceChildren() {} } };
  const context = vm.createContext({ state: { hosts }, core: core(), $: id => controls[id], node: (tag, cls, text) => ({ textContent: text }), t: key => key, updateAuthenticationFields() {}, setHostSshOptions() {}, quickConnecting: false, setTimeout() {}, document: { createElement: () => ({}) } });
  const start = app.indexOf('function editHost(');
  vm.runInContext(app.slice(start, app.indexOf('\n}', start) + 2), context);
  context.editHost(hosts[0]);
  assert.deepEqual(elements.get('jumpHostID').children.map(child => child.value), ['']);
  context.editHost(hosts[2]);
  assert.deepEqual(elements.get('jumpHostID').children.map(child => child.value), ['', 'middle', 'outer']);
  assert.equal(elements.get('jumpHostID').value, 'middle');
  context.editHost();
  assert.equal(elements.get('jumpHostID').children.length, 4);
});

test('gateway authentication identifies the prompted hop and ambiguous prompts cannot remember credentials', async () => {
  const start = app.indexOf('function queueAuthentication(');
  const production = app.slice(start, app.indexOf('\n}', start) + 2);
  const session = { id: 'ssh', hostID: 'destination', running: true };
  const state = { sessions: new Map([['ssh', session]]), uploads: new Map(), hosts: [{ id: 'destination', username: 'final', hostname: 'target.example', port: 22 }] };
  const dialogs = [], answers = [];
  const element = (tag, className, textContent) => ({ tag, className, textContent, children: [], append(...children) { this.children.push(...children); } });
  const context = vm.createContext({ state, node: element, interruptMacros() {}, activateSession() {}, toast(message) { throw new Error(message); },
    document: { querySelector: () => null, createElement: tag => element(tag), createTextNode: text => element('text', '', text) },
    t: key => key, utilityDialog: async (...args) => { dialogs.push(args); return 'fixture-answer'; },
    request: async (action, payload) => { answers.push({ action, payload }); },
  });
  vm.runInContext('let authenticationQueue = Promise.resolve(), authenticationSession = null;\n' + production, context);
  context.queueAuthentication({ id: 'ssh', requestID: 'known', password: true, endpoint: 'gateway@gw.example:2222', route: 'gw → target', prompt: 'Password:' });
  await vm.runInContext('authenticationQueue', context);
  assert.match(dialogs[0][1], /^gateway@gw.example:2222\n/);
  assert.ok(dialogs[0][2].content.children.some(child => child.tag === 'label'));
  assert.equal(answers[0].payload.answer.remember, true);
  context.queueAuthentication({ id: 'ssh', requestID: 'unknown', password: false, ambiguous: true, route: 'gateway@gw.example:2222 → final@target.example:22', prompt: 'OTP:' });
  await vm.runInContext('authenticationQueue', context);
  assert.match(dialogs[1][1], /^gateway@gw.example:2222 → final@target.example:22\n/);
  assert.ok(dialogs[1][2].content.children.some(child => child.textContent?.includes('chỉ dùng một lần')));
  assert.ok(!dialogs[1][2].content.children.some(child => child.tag === 'label'));
  assert.equal(answers[1].payload.answer.remember, false);
});

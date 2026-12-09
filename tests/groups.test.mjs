import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../src/catalog.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const ctx = vm.createContext({}); vm.runInContext(source, ctx);
const catalog = ctx.DATermCatalog, plain = value => JSON.parse(JSON.stringify(value));
const hosts = [{ id: 'a', name: 'Root', group: ' A / ' }, { id: 'b', name: '日本語 <script>', group: 'A/B' }, { id: 'c', name: 'Other', group: 'AB/B' }, { id: 'd', name: 'Outside', group: '' }];

test('group plans match whole path segments and preserve descendants, Unicode and ungrouped scope', () => {
  assert.deepEqual(plain(catalog.movePlan(hosts, 'A', 'Target/Việt')), [{ id: 'a', name: 'Root', group: 'Target/Việt' }, { id: 'b', name: '日本語 <script>', group: 'Target/Việt/B' }]);
  assert.deepEqual(plain(catalog.movePlan(hosts, 'A', '').map(host => host.group)), ['', 'B']);
  assert.deepEqual(plain(catalog.movePlan(hosts, '', 'Target').map(host => host.id)), ['d']);
  for (const target of ['A', 'A/B', 'bad\nname', '日'.repeat(120)]) assert.throws(() => catalog.movePlan(hosts, 'A', target));
});

function fixture({ review = () => true, fail = false, profiles = hosts } = {}) {
  class Element {
    constructor(tag, className = '', text = '') { this.tag = tag; this.className = className; this.textContent = text; this.value = ''; this.children = []; this.listeners = {}; this.classList = { toggle() {} }; }
    append(...children) { this.children.push(...children); if (this.tag === 'select' && !this.value) this.value = children[0]?.value || ''; }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, action) { this.listeners[name] = action; }
  }
  const start = app.indexOf('async function manageGroup('), production = app.slice(start, app.indexOf('\n}', start) + 2);
  const state = { hosts: profiles, active: 'terminal', selectedHost: 'b', sessions: new Map([['terminal', { running: true, hostID: 'b' }]]) }, requests = [], opens = [], edits = [], messages = [], renders = [];
  const all = element => [element, ...element.children.flatMap(all)];
  const context = vm.createContext({ state, groupBusy: false, DATermCatalog: catalog, document: { querySelector: () => null, createElement: tag => new Element(tag) }, node: (...args) => new Element(...args), t: key => key,
    utilityDialog: async (title, description, options) => review({ options, elements: all(options.content), title, description }),
    request: async (action, payload) => { requests.push({ action, payload: plain(payload) }); if (fail) throw Error('write fixture failed'); return { count: 2, hosts: profiles.map(host => host.id === 'a' ? { ...host, group: 'Target' } : host.id === 'b' ? { ...host, group: 'Target/B' } : host) }; },
    openSession: async (...args) => opens.push(args), editHost: (...args) => edits.push(args), renderHome: () => renders.push('home'), renderSidebar: () => renders.push('sidebar'), showHost: id => renders.push(id), toast: (...args) => messages.push(args),
  });
  vm.runInContext(production, context);
  return { context, state, requests, opens, edits, messages, renders };
}
function change(elements, value) { const action = elements.find(element => element.tag === 'select'); action.value = value; action.listeners.change(); }

test('moving a filtered branch previews all members and sends one atomic mutation without opening tabs', async () => {
  const f = fixture({ review: ({ options, elements }) => {
    const target = elements.find(element => element.tag === 'input'); target.value = 'Target'; target.listeners.input(); assert.equal(options.validate(), '');
    return true;
  } });
  const original = f.state.sessions.get('terminal');
  await f.context.manageGroup({ key: '[true,"A"]' });
  assert.deepEqual(f.requests, [{ action: 'moveGroup', payload: { source: 'A', destination: 'Target', expected: [{ id: 'a', group: ' A / ' }, { id: 'b', group: 'A/B' }] } }]);
  assert.equal(f.state.hosts[1].group, 'Target/B'); assert.equal(f.state.hosts[2], hosts[2]);
  assert.equal(f.state.active, 'terminal'); assert.equal(f.state.sessions.get('terminal'), original); assert.equal(f.opens.length, 0);
  assert.equal(f.context.groupBusy, false);
});

test('cancellation and native write failure preserve profiles and sessions', async () => {
  for (const cancel of [true, false]) {
    const f = fixture({ fail: true, review: () => !cancel });
    await f.context.manageGroup({ key: '[true,"A"]' });
    assert.equal(f.state.hosts, hosts); assert.equal(f.state.active, 'terminal'); assert.equal(f.requests.length, cancel ? 0 : 1); assert.equal(f.context.groupBusy, false);
  }
});

test('open group uses explicit selections, validates 1–20, and does not mutate profiles', async () => {
  const profiles = Array.from({ length: 25 }, (_, index) => ({ id: `host-${index}`, name: `Server ${index}`, group: 'A' }));
  const f = fixture({ profiles, review: ({ options, elements }) => {
    change(elements, 'open');
    const preview = elements.find(element => element.className === 'group-preview');
    const checks = preview.children.map(row => row.children[0]); assert.equal(checks.filter(check => check.checked).length, 20);
    assert.equal(options.validate(), ''); checks[20].checked = true; assert.match(options.validate(), /1 đến 20/);
    checks.forEach(check => { check.checked = false; }); assert.match(options.validate(), /1 đến 20/);
    checks[24].checked = true; return true;
  } });
  await f.context.manageGroup({ key: '[true,"A"]' });
  assert.deepEqual(f.opens, [['connect', 'host-24']]); assert.equal(f.requests.length, 0); assert.equal(f.state.hosts, profiles);
});

test('add server preselects the target group and waits for the ordinary host editor to save', async () => {
  const f = fixture({ review: ({ elements, options }) => {
    change(elements, 'add'); const target = elements.find(element => element.tag === 'input'); target.value = 'Target / 日本語';
    assert.equal(options.validate(), ''); return true;
  } });
  await f.context.manageGroup({ key: '[true,"A"]' });
  assert.deepEqual(f.edits, [[null, 'Target/日本語']]); assert.equal(f.requests.length, 0); assert.equal(f.state.hosts, hosts);
});

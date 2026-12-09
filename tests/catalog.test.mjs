import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('../src/catalog.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const coreSource = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const context = vm.createContext({}); vm.runInContext(source, context);
const { Catalog, tree } = context.DATermCatalog;
const plain = value => JSON.parse(JSON.stringify(value));
const host = (id, group, name = id) => ({ id, group, name, hostname: `${id}.example.com`, username: 'demo', port: 22 });
function storage(value = '{}') { return { getItem: () => value, setItem: (_, next) => { value = next; } }; }
function extract(name) { const start = app.indexOf(`function ${name}(`); return app.slice(start, app.indexOf('\n}', start) + 2); }

test('nested groups retain all hosts, distinguish fallback names and do not mutate profiles', () => {
  const hosts = [host('a', 'Customer / Production'), host('b', 'Customer/Test'), host('c', 'Customer'), host('d', ''), host('e', 'Ungrouped'), host('f', '__proto__/constructor'), host('g', 'Customer// Production/')];
  const before = JSON.stringify(hosts), branches = tree(hosts, 'Ungrouped');
  const customer = branches.find(branch => branch.name === 'Customer');
  assert.equal(customer.count, 4); assert.equal(customer.hosts[0].id, 'c');
  assert.deepEqual(plain(customer.children.map(branch => [branch.name, branch.count])), [['Production', 2], ['Test', 1]]);
  assert.equal(branches.filter(branch => branch.name === 'Ungrouped').length, 2);
  assert.equal(JSON.stringify(hosts), before);
  assert.equal(tree([host('d', '')], '日本語')[0].key, tree([host('d', '')], 'Ungrouped')[0].key);
  const all = branch => [...branch.hosts.map(host => host.id), ...branch.children.flatMap(all)];
  assert.deepEqual(plain(branches.flatMap(all).sort()), hosts.map(host => host.id).sort());
});

test('favorites, recent order, collapsed groups and mode survive reopening without host secrets', () => {
  const backing = storage(), catalog = new Catalog(backing), profiles = [host('a', ''), host('b', ''), host('c', '')];
  catalog.toggleFavorite('b'); catalog.mode = 'favorites'; catalog.collapsed.add('[true,"Customer"]');
  catalog.opened('a'); catalog.opened('b'); catalog.opened('a'); assert.equal(catalog.save(), true);
  const reopened = new Catalog(backing);
  assert.deepEqual(plain(reopened.hosts(profiles).map(host => host.id)), ['b']);
  assert.ok(reopened.collapsed.has('[true,"Customer"]'));
  reopened.mode = 'recent';
  assert.deepEqual(plain(reopened.hosts(profiles).map(host => host.id)), ['a', 'b']);
  assert.deepEqual(plain(reopened.hosts(profiles.slice(1)).map(host => host.id)), ['b']);
  assert.doesNotMatch(backing.getItem(), /hostname|username|password|example\.com/);
  reopened.toggleFavorite('b'); reopened.mode = 'favorites'; assert.equal(reopened.hosts(profiles).length, 0);
  for (let n = 0; n < 50; n++) reopened.opened(`id-${n}`);
  assert.equal(reopened.recent.length, 20); assert.equal(reopened.recent[0], 'id-49');
});

test('malformed preferences and unavailable storage keep navigation usable', () => {
  for (const value of ['null', 'oops', '{"favorites":3,"recent":[null,{},"a","a"],"mode":"bad"}']) {
    const catalog = new Catalog(storage(value)); assert.equal(catalog.mode, 'all');
    assert.ok(catalog.recent.every(id => typeof id === 'string'));
  }
  const catalog = new Catalog({ getItem() { throw Error('denied'); }, setItem() { throw Error('quota'); } });
  catalog.toggleFavorite('a'); assert.equal(catalog.save(), false); assert.ok(catalog.favorites.has('a'));
  assert.equal(new Catalog().save(), false);
});

function sidebarFixture() {
  class Element {
    constructor(tag, className = '', text = '') { this.tag = tag; this.className = className; this.textContent = text; this.children = []; this.listeners = {}; this.attributes = {}; this.isConnected = true; this.classList = { toggle() {} }; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(event, action) { this.listeners[event] = action; }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name]; }
  }
  const controls = new Map(['#host-count', '#host-list', '#catalog-mode', '#clear-recent', '#search'].map(key => [key, new Element('control')])); controls.get('#search').value = '';
  const catalog = new Catalog(storage()), state = { hosts: [host('a', 'Customer/Production'), host('b', 'Customer/Test')], selectedHost: 'a', sessions: new Map([['existing', { running: true, hostID: 'a' }]]), active: 'existing' };
  const calls = [], messages = [];
  const ctx = vm.createContext({ state, catalog, DATermCatalog: context.DATermCatalog,
    $: selector => controls.get(selector), node: (...args) => new Element(...args), icon: () => new Element('icon'),
    button: (label, className, action) => { const element = new Element('button', className, label); element.addEventListener('click', action); return element; },
    showHost: id => calls.push(['show', id]), openSession: (...args) => calls.push(args), editHost() {}, toast: (...args) => messages.push(args), t: key => key,
  });
  vm.runInContext(coreSource + '\nconst core = DATermCore;\n' + ['saveCatalog', 'favoriteButton', 'sidebarHost', 'renderSidebar'].map(extract).join('\n'), ctx);
  const all = element => [element, ...element.children.flatMap(all)];
  return { ctx, controls, catalog, state, all, calls };
}

test('sidebar search opens collapsed branches temporarily, favorites never open a session, recent order stays intact', () => {
  const f = sidebarFixture(), key = tree(f.state.hosts, 'Chưa phân nhóm')[0].key;
  f.catalog.collapsed.add(key); f.ctx.renderSidebar();
  const list = f.controls.get('#host-list'); assert.equal(list.children[0].open, false);
  f.controls.get('#search').value = 'Production'; f.ctx.renderSidebar();
  assert.equal(list.children[0].open, true); list.children[0].listeners.toggle(); assert.ok(f.catalog.collapsed.has(key));
  const favorite = f.all(list).find(element => element.className === 'favorite-button'); favorite.listeners.click();
  assert.ok(f.catalog.favorites.has('a')); assert.equal(f.state.active, 'existing'); assert.equal(f.calls.length, 0);
  f.controls.get('#search').value = ''; f.catalog.mode = 'favorites'; f.ctx.renderSidebar();
  assert.equal(f.all(list).filter(element => element.className === 'host-row').length, 1);
  f.catalog.opened('a'); f.catalog.opened('b'); f.catalog.mode = 'recent'; f.ctx.renderSidebar();
  assert.deepEqual(f.all(list).filter(element => element.tag === 'strong').map(element => element.textContent), ['b', 'a']);
  f.catalog.mode = 'all'; f.ctx.renderSidebar(); assert.equal(list.children[0].open, false);
});

test('opening accepted SSH/SFTP sessions records recency, failed launches and local terminals do not', async () => {
  const start = app.indexOf('async function openSession('), production = app.slice(start, app.indexOf('\n}', start) + 2);
  for (const [kind, result, throws, expected] of [['connect', {}, false, 1], ['sftp', {}, false, 1], ['connect', false, false, 0], ['connect', null, true, 0], ['local', {}, false, 0]]) {
    const catalog = new Catalog(storage()), profile = host('a', ''), state = { hosts: [profile], sessions: new Map(), active: '' };
    const ctx = vm.createContext({ state, catalog, crypto: { randomUUID: () => 'session' }, sessionSequence: 0, sessionTitle: () => 'title',
      t: value => value, createTerminal: session => { session.term = { write() {}, focus() {}, cols: 80, rows: 24 }; }, activateSession: id => { state.active = id; },
      request: async () => { if (throws) throw Error('fixture'); return result; }, saveCatalog: () => catalog.save(),
      closeSession: async id => state.sessions.delete(id), renderSidebar() {}, updateStatus() {}, renderTabs() {}, renderTerminalToolbar() {}, toast() {},
    });
    vm.runInContext(coreSource + '\nconst core = DATermCore;\n' + extract('sessionHost') + '\n' + production, ctx); await ctx.openSession(kind, kind === 'local' ? null : 'a'); assert.equal(catalog.recent.length, expected, `${kind}/${result}/${throws}`);
  }
});

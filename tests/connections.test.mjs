import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function manageConnections(');
const production = source.slice(start, source.indexOf('\n}', start) + 2);
const coreSource = await readFile(new URL('../src/core.js', import.meta.url), 'utf8');
const descriptionStart = source.indexOf('function sshSettingsDescription(');
const settingsDescription = source.slice(descriptionStart, source.indexOf('\n}', descriptionStart) + 2);
const host = { id: 'existing', name: 'Existing', group: 'Production', hostname: 'example.com', username: 'demo', port: 22, authMethod: 'password', keyPath: '', note: '' };
const incoming = [{ ...host, id: 'preview-a', hostname: 'EXAMPLE.COM', name: 'Duplicate' }, { ...host, id: 'preview-b', hostname: 'new.example.com', name: '日本語 · Việt', note: '<script>literal note</script>' }];
function fixture({ review = () => true, native } = {}) {
  const elements = [], requests = [], messages = [], renders = [];
  const controls = new Map(['#import-connections', '#export-connections'].map(key => [key, { disabled: false }]));
  const state = { hosts: [host], active: 'ssh-current', sessions: new Map([['ssh-current', { running: true }]]) };
  const make = (tag, className, text) => {
    const result = { tag, className, textContent: text, checked: false, children: [], listeners: {}, append(...children) { this.children.push(...children); }, addEventListener(event, action) { this.listeners[event] = action; } };
    elements.push(result); return result;
  };
  const dialogs = [];
  const context = vm.createContext({ state, connectionsBusy: false, node: make, document: { querySelector: () => null, createElement: tag => make(tag) },
    $: selector => controls.get(selector), t: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, key) => values[key]),
    renderHome: () => renders.push('home'), renderSidebar: () => renders.push('sidebar'), toast: (...args) => messages.push(args),
    utilityDialog: async (title, description, options) => { dialogs.push({ title, description, options }); return review({ title, description, options, elements, dialogs }); },
    request: async (action, payload) => {
      assert.ok([...controls.values()].every(control => control.disabled));
      requests.push({ action, payload });
      if (native) return native(action, payload);
      if (action === 'readConnections') return { fileName: 'connections.json', hosts: incoming };
      if (action === 'importConnections') return { count: payload.hosts.length, hosts: [host, ...payload.hosts.map(h => ({ ...h, id: `new-${h.id}` }))] };
      if (action === 'exportConnections') return { count: 1 };
      throw new Error(`Unexpected native action: ${action}`);
    },
  });
  vm.runInContext(coreSource + '\nconst core = DATermCore;\n' + settingsDescription + '\n' + production, context);
  return { context, state, elements, requests, messages, renders, controls, dialogs };
}

test('import previews settings, skips duplicate endpoints by default, adds only selected hosts and keeps the current tab', async () => {
  const f = fixture({ review: ({ options, elements }) => {
    const [all, duplicate, added] = elements.filter(element => element.tag === 'input');
    assert.equal(duplicate.checked, false); assert.equal(added.checked, true);
    assert.equal(all.checked, false); assert.equal(all.indeterminate, true);
    assert.equal(options.validate(), '');
    return true;
  } });
  const originalSession = f.state.sessions.get('ssh-current');
  await f.context.manageConnections('import');
  assert.deepEqual(f.requests.map(request => request.action), ['readConnections', 'importConnections']);
  assert.equal(f.requests[1].payload.hosts.length, 1); assert.equal(f.requests[1].payload.hosts[0].name, '日本語 · Việt');
  assert.equal(f.state.hosts[0], host); assert.equal(f.state.hosts.length, 2);
  assert.equal(f.state.active, 'ssh-current'); assert.equal(f.state.sessions.size, 1);
  assert.equal(f.state.sessions.get('ssh-current'), originalSession);
  assert.ok(f.elements.some(element => element.tag === 'pre' && element.textContent === '<script>literal note</script>'));
  assert.deepEqual(f.renders, ['home', 'sidebar']);
  assert.ok([...f.controls.values()].every(control => !control.disabled));
});

test('select all and individual choices update selection and reject an empty import', async () => {
  const f = fixture({ review: ({ options, elements }) => {
    const [all, duplicate, added] = elements.filter(element => element.tag === 'input');
    all.checked = true; all.listeners.change(); assert.equal(duplicate.checked, true);
    all.checked = false; all.listeners.change(); assert.equal(added.checked, false);
    assert.equal(options.validate(), 'Hãy chọn ít nhất một kết nối.');
    duplicate.checked = true; duplicate.listeners.change(); assert.equal(all.indeterminate, true);
    return true;
  } });
  await f.context.manageConnections('import');
  assert.equal(f.requests[1].payload.hosts.length, 1);
  assert.equal(f.requests[1].payload.hosts[0].name, 'Duplicate');
});

test('import requires selected gateway dependencies and displays the gateway name', async () => {
  const gateway = { ...incoming[0], name: 'Gateway 日本語' };
  const target = { ...incoming[1], jumpHostID: gateway.id };
  const f = fixture({ native: async (action, payload) => {
    if (action === 'readConnections') return { fileName: 'gateway.json', hosts: [gateway, target] };
    assert.equal(action, 'importConnections');
    return { count: payload.hosts.length, hosts: payload.hosts };
  }, review: ({ options, elements }) => {
    const [, gatewayChoice, targetChoice] = elements.filter(element => element.tag === 'input');
    assert.equal(gatewayChoice.checked, false); assert.equal(targetChoice.checked, true);
    assert.equal(options.validate(), 'Hãy chọn cả SSH gateway của các kết nối đã chọn.');
    gatewayChoice.checked = true; gatewayChoice.listeners.change();
    assert.equal(options.validate(), '');
    return true;
  } });
  await f.context.manageConnections('import');
  assert.equal(f.requests[1].payload.hosts.length, 2);
  assert.ok(f.elements.some(element => element.textContent === 'SSH gateway: Gateway 日本語'));
  assert.equal(f.state.active, 'ssh-current');
});

test('import previews agent authentication, commands and literal environment without running a session', async () => {
  const profile = { ...incoming[1], authMethod: 'agent', keyPath: '', sshOptions: { command: '<script>review only</script>', environment: [{ name: 'DATERM_LITERAL', value: '日本語 100% "quote"' }], compression: true } };
  const f = fixture({ native: async (action, payload) => {
    if (action === 'readConnections') return { fileName: 'advanced.json', hosts: [profile] };
    assert.equal(action, 'importConnections'); return { count: 1, hosts: payload.hosts };
  } });
  await f.context.manageConnections('import');
  assert.ok(f.elements.some(element => element.textContent === 'SSH agent'));
  assert.ok(f.elements.some(element => element.tag === 'pre' && element.textContent === profile.sshOptions.command));
  assert.ok(f.elements.some(element => element.tag === 'pre' && element.textContent === 'DATERM_LITERAL=日本語 100% "quote"'));
  assert.deepEqual(f.requests.map(request => request.action), ['readConnections', 'importConnections']);
  assert.equal(f.state.active, 'ssh-current');
});

test('cancelling preview or the picker, an empty file and parse failures never write settings', async () => {
  for (const mode of ['preview', 'picker', 'empty', 'broken']) {
    const f = fixture({ review: () => false, native: async action => {
      assert.equal(action, 'readConnections');
      if (mode === 'broken') throw new Error('Invalid JSON');
      return mode === 'picker' ? null : { fileName: 'fixture.json', hosts: mode === 'empty' ? [] : incoming };
    } });
    await f.context.manageConnections('import');
    assert.equal(f.requests.length, 1); assert.deepEqual(f.state.hosts, [host]); assert.deepEqual(f.renders, []);
    assert.ok([...f.controls.values()].every(control => !control.disabled));
  }
});

test('failed saves keep the preview and choices for retry without changing current profiles', async () => {
  let saves = 0;
  const f = fixture({ review: ({ dialogs }) => dialogs.length === 1, native: async (action) => {
    if (action === 'readConnections') return { fileName: 'fixture.json', hosts: incoming };
    saves++; throw new Error('Disk full');
  } });
  await f.context.manageConnections('import');
  assert.equal(saves, 1); assert.equal(f.dialogs.length, 2);
  assert.equal(f.dialogs[0].options.content, f.dialogs[1].options.content);
  assert.deepEqual(f.state.hosts, [host]); assert.ok(f.messages.some(([message]) => message === 'Disk full'));
});

test('export requires review, handles cancelling the save dialog and keeps terminal state', async () => {
  const cancelled = fixture({ review: () => false }); await cancelled.context.manageConnections('export');
  assert.deepEqual(cancelled.requests, []);
  const saved = fixture(); await saved.context.manageConnections('export');
  assert.deepEqual(saved.requests.map(request => request.action), ['exportConnections']);
  assert.equal(saved.state.active, 'ssh-current'); assert.equal(saved.state.sessions.size, 1);
  const pickerCancelled = fixture({ native: async () => null }); await pickerCancelled.context.manageConnections('export');
  assert.deepEqual(pickerCancelled.messages, []);
});

test('only one import/export workflow can be active and existing dialogs are preserved', async () => {
  let release;
  const f = fixture({ native: () => new Promise(resolve => { release = resolve; }) });
  const pending = f.context.manageConnections('import');
  await f.context.manageConnections('export'); assert.equal(f.requests.length, 1); assert.equal(f.dialogs.length, 0);
  release(null); await pending;
  f.context.document.querySelector = () => ({});
  await f.context.manageConnections('import'); assert.equal(f.requests.length, 1);
});

test('retrying an import waits for a concurrent SSH authentication dialog without replacing it', async () => {
  let open = null, close;
  const f = fixture({ review: ({ dialogs }) => dialogs.length === 1, native: async action => {
    if (action === 'readConnections') return { fileName: 'fixture.json', hosts: incoming };
    open = { addEventListener(event, listener, options) { assert.equal(event, 'close'); assert.equal(options.once, true); close = listener; } };
    throw new Error('Save failed');
  } });
  f.context.document.querySelector = () => open;
  const pending = f.context.manageConnections('import');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.dialogs.length, 1); assert.equal(typeof close, 'function');
  open = null; close(); await pending;
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.dialogs[0].options.content, f.dialogs[1].options.content);
});

test('OpenSSH preview reports skipped hosts literally, exposes fixed authentication and imports only accepted profiles', async () => {
  const warning = '<img src=x onerror=execute()>: unsupported ProxyCommand';
  const f = fixture({ native: async (action, payload) => {
    if (action === 'readConnections') return { fileName: 'config', source: 'openssh', hosts: [incoming[1]], warnings: [warning] };
    assert.equal(action, 'importConnections'); return { count: 1, hosts: payload.hosts };
  }, review: ({ elements }) => {
    assert.ok(elements.some(element => element.tag === 'pre' && element.textContent === warning));
    assert.ok(elements.some(element => element.textContent?.includes('một phương thức đăng nhập cố định')));
    return true;
  } });
  await f.context.manageConnections('import');
  assert.deepEqual(f.requests.map(request => request.action), ['readConnections','importConnections']);
  assert.equal(f.state.active,'ssh-current');
});

test('OpenSSH with only unsupported hosts shows diagnostics without writing or replacing an authentication dialog', async () => {
  for (const busy of [false, true]) {
    const f = fixture({ native: async () => {
      if (busy) f.context.document.querySelector = () => ({});
      return { fileName: 'config', hosts: [], warnings: ['bad: IdentityFile required'] };
    } });
    await f.context.manageConnections('import');
    assert.equal(f.requests.length,1);
    assert.equal(f.dialogs.length,busy ? 0 : 1);
    assert.deepEqual(f.state.hosts,[host]); assert.equal(f.state.active,'ssh-current');
  }
});

test('import previews tunnel listeners and destinations without starting any connections', async () => {
 const rule={kind:'remote',bindAddress:'::1',listenPort:9090,destinationHost:'database.internal',destinationPort:5432};
 const f=fixture({native:async(action,payload)=>{
  if(action==='readConnections')return {fileName:'tunnels.json',hosts:[{...incoming[1],sshOptions:{forwards:[rule]}}]};
  assert.equal(action,'importConnections');assert.deepEqual(payload.hosts[0].sshOptions.forwards,[rule]);return {count:1,hosts:payload.hosts};
 }});await f.context.manageConnections('import');
 assert.ok(f.elements.some(element=>element.tag==='pre'&&element.textContent==='Remote [::1]:9090 → database.internal:5432'));
 assert.equal(f.state.active,'ssh-current');assert.equal(f.state.sessions.size,1);
});

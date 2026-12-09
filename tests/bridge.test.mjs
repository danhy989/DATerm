import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('../src/bridge.js', import.meta.url), 'utf8');

test('bridge serializes input to each session and preserves independent sessions', async () => {
  const calls = []; const release = [];
  const window = { nativeEvent() {}, __TAURI__: { core: { invoke(command, { action, payload }) {
    calls.push([action, payload.id, payload.data]);
    return new Promise(resolve => release.push(resolve));
  } } } };
  vm.runInNewContext(source, { window });
  window.DATermBridge.send('input', { id: 'a', data: 'one' });
  window.DATermBridge.send('input', { id: 'a', data: 'two' });
  window.DATermBridge.send('input', { id: 'b', data: 'other' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [['input', 'a', 'one'], ['input', 'b', 'other']]);
  release[0](true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls[2], ['input', 'a', 'two']);
  release[1](true); release[2](true);
});
test('terminal channel delivers events without exposing a general shell API', async () => {
  const events = []; let channel;
  const window = { nativeEvent: e => events.push(e), __TAURI__: { core: {
    Channel: class { constructor() { channel = this; } },
    invoke: async (name, args) => { assert.equal(name, 'start_session'); assert.equal(args.kind, 'local'); return true; },
  } } };
  vm.runInNewContext(source, { window });
  assert.equal(await window.DATermBridge.request('local', { id: 'session' }), true);
  const event = { type: 'data', id: 'session', data: 'QUJD' }; channel.onmessage(event);
  assert.deepEqual(events, [event]);
});
test('browser preview cannot start a native operation', async () => {
  const window = {}; vm.runInNewContext(source, { window });
  await assert.rejects(window.DATermBridge.request('local'), /DATerm/);
});
test('the app updater invokes its own command and routes progress separately from terminal events', async () => {
  const stages = [];
  const window = { nativeEvent() { throw new Error('Unexpected terminal event'); }, __TAURI__: { core: {
    Channel: class {},
    invoke: async (name, { progress }) => {
      assert.equal(name, 'check_and_update');
      progress.onmessage({ stage: 'downloading', version: '1.2.3', percent: 50 });
      return 'restarting';
    },
  } } };
  vm.runInNewContext(source, { window });
  assert.equal(await window.DATermBridge.request('checkForUpdates', {}, event => stages.push(event)), 'restarting');
  assert.deepEqual(stages, [{ stage: 'downloading', version: '1.2.3', percent: 50 }]);
});
test('ready installs native file drag listeners once and forwards paths and positions', async () => {
  const listeners = new Map(), received = [];
  const window = { nativeFileDrop: event => received.push(event), __TAURI__: {
    event: { listen: async (name, callback) => { assert.ok(!listeners.has(name)); listeners.set(name, callback); } },
    core: { invoke: async () => ({}) },
  } };
  vm.runInNewContext(source, { window });
  await window.DATermBridge.request('ready');
  await window.DATermBridge.request('ready');
  const payload = { paths: ['/tmp/Tiếng Việt.txt'], position: { x: 370, y: 250 } };
  for (const type of ['enter', 'over', 'drop', 'leave']) listeners.get(`tauri://drag-${type}`)({ payload });
  assert.equal(received.length, 4);
  assert.deepEqual(received.map(e => e.type), ['enter', 'over', 'drop', 'leave']);
  assert.deepEqual(received[2].paths, payload.paths);
  assert.deepEqual(received[2].position, payload.position);
});
test('background upload events go to their own callback without creating a terminal session', async () => {
  let channel; const events = [];
  const window = { nativeEvent() { throw new Error('Must not use the terminal event handler'); }, __TAURI__: { core: {
    Channel: class { constructor() { channel = this; } }, invoke: async (command, args) => { assert.equal(command, 'start_session'); assert.equal(args.kind, 'upload'); return true; },
  } } };
  vm.runInNewContext(source, { window });
  await window.DATermBridge.request('upload', { id: 'background' }, event => events.push(event));
  const event = { type: 'exit', id: 'background', code: 0 }; channel.onmessage(event); assert.deepEqual(events, [event]);
});
test('input send returns native completion so macro playback can await writes and stop on failure', async () => {
  let complete, fail; const events=[];
  const window={nativeEvent:event=>events.push(event),__TAURI__:{core:{invoke:()=>new Promise((resolve,reject)=>{complete=resolve;fail=reject;})}}};
  vm.runInNewContext(source,{window});
  const first=window.DATermBridge.send('input',{id:'a',data:'one'});assert.equal(typeof first.then,'function');
  await new Promise(resolve=>setImmediate(resolve));complete(true);assert.equal(await first,true);
  const next=window.DATermBridge.send('input',{id:'a',data:'two'});await new Promise(resolve=>setImmediate(resolve));fail(Error('disconnected'));
  await assert.rejects(next,/disconnected/);assert.equal(events.length,1);
});
test('a cancelled macro input waiting behind an earlier write never reaches native dispatch', async () => {
  let release; const calls=[];
  const window={__TAURI__:{core:{invoke:async(_,args)=>{calls.push(args.payload.data);if(args.payload.data==='manual')return new Promise(resolve=>{release=resolve;});return true;}}}};
  vm.runInNewContext(source,{window});
  const manual=window.DATermBridge.send('input',{id:'a',data:'manual'});const controller=new AbortController();
  const queued=window.DATermBridge.send('input',{id:'a',data:'cancelled'},{signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));controller.abort();release(true);await manual;assert.equal(await queued,false);assert.deepEqual(calls,['manual']);
});

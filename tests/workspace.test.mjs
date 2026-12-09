import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/workspace.js';
const { Workspace } = globalThis.DATermWorkspace;
test('splits keep active session first, reuse sessions, and leave empty slots without starting processes', () => {
  const w = new Workspace();
  w.activate('b', ['a','b','c']); w.resize(4, ['a','b','c'], 'b');
  assert.deepEqual(w.slots, ['b','a','c',null]);
  w.activate('d', ['a','b','c','d']); assert.deepEqual(w.slots,['b','a','c','d']);
  w.resize(1,['a','b','c','d'],'c'); assert.deepEqual(w.slots,['c']);
});
test('switching a filled pane replaces only that pane and choosing an already visible session swaps panes', () => {
  const w = new Workspace(); w.resize(2,['a','b','c'],'a');
  w.activate('b',['a','b','c']); w.activate('c',['a','b','c']);
  assert.deepEqual(w.slots,['a','c']);
  w.place('a',1); assert.deepEqual(w.slots,['c','a']);
  assert.equal(w.focus,1);
  w.activate('missing',['a','b','c']);assert.deepEqual(w.slots,['c','a']);
});
test('closing one session preserves other visible sessions and fills from hidden sessions without duplicates', () => {
  const w = new Workspace();w.resize(4,['a','b','c','d','e'],'a');
  w.remove('b',['a','c','d','e']);assert.deepEqual(w.slots,['a','e','c','d']);
  w.remove('c',['a','d','e']);assert.deepEqual(w.slots,['a','e',null,'d']);
  w.resize(3,['a','d','e'],'a');assert.equal(w.size,4);
});

test('workspace snapshots preserve layout, order and Unicode names without credentials, commands or output', () => {
  const { snapshot, readSnapshot } = globalThis.DATermWorkspace;
  const sessions = new Map([
    ['a', { id: 'a', kind: 'connect', hostID: 'host', customName: '日本語 · Việt', password: 'secret', term: { output: 'private output' }, command: 'old-command' }],
    ['transfer', { id: 'transfer', kind: 'upload', hostID: 'host' }],
    ['b', { id: 'b', kind: 'local', hostID: 'ignored', customName: '' }],
  ]);
  const w = new Workspace(); w.resize(4, [...sessions.keys()], 'b');
  const saved = snapshot(sessions, w, 'a');
  assert.deepEqual(saved, { version: 1, size: 4, sessions: [{ kind: 'connect', hostID: 'host', name: '日本語 · Việt' }, { kind: 'local', hostID: null, name: '' }], slots: [1,0,-1,-1], active: 0 });
  assert.deepEqual(readSnapshot(JSON.stringify(saved)), saved);
  const dirty = { ...saved, password: 'secret', sessions: saved.sessions.map(entry => ({ ...entry, password: 'secret', command: 'do not run' })) };
  assert.deepEqual(readSnapshot(JSON.stringify(dirty)), saved);
});
test('workspace rejects malformed layouts and unsafe entries without modifying the saved input', () => {
  const { readSnapshot } = globalThis.DATermWorkspace;
  const valid = { version: 1, size: 2, sessions: [{ kind: 'local', name: '' }], slots: [0,-1], active: 0 };
  for (const patch of [{ version: 2 }, { size: 3 }, { slots: [0,0] }, { slots: [0] }, { slots: [0,1] }, { slots: [0,0.5] }, { active: 1 }, { sessions: [{ kind: 'upload', name: '' }] }, { sessions: [{ kind: 'connect', name: '' }] }, { sessions: [{ kind: 'local', name: '\x1bmalicious' }] }, { sessions: [{ kind: 'local', name: 'x'.repeat(121) }] }, { sessions: Array.from({ length: 101 }, () => ({ kind: 'local', name: '' })) }]) {
    const source = JSON.stringify({ ...valid, ...patch });
    assert.throws(() => readSnapshot(source));
  }
  assert.equal(readSnapshot(null), null);
  assert.throws(() => readSnapshot('{broken'));
});

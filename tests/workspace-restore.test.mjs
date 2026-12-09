import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/workspace.js';
const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
const start = app.indexOf('async function restoreWorkspace(');
const production = app.slice(start, app.indexOf('\n}', start) + 2);
function fixture({ approved = true, closeFirst = false } = {}) {
  const state = { hosts: [{ id: 'host' }], sessions: new Map() };
  const saved = { version: 1, size: 4, sessions: [{ kind: 'local', hostID: null, name: '日本語' }, { kind: 'connect', hostID: 'removed', name: 'missing' }, { kind: 'connect', hostID: 'host', name: 'Việt' }], slots: [2,0,1,-1], active: 2 };
  const calls = [], activations = [], persisted = [], errors = [];
  const button = { disabled: false, classList: { add() {} } };
  const workspace = new globalThis.DATermWorkspace.Workspace();
  const context = vm.createContext({ state, workspace, previousWorkspace: saved, restoringWorkspace: false,
    $: () => button, t: key => key, utilityDialog: async () => approved,
    openSession: async (kind, hostID, extra) => {
      const session = { id: `s${calls.length}`, kind, hostID, customName: extra.customName };
      calls.push([kind, hostID, extra]); state.sessions.set(session.id, session);
      if (closeFirst && calls.length === 2) state.sessions.delete('s0');
      return session;
    },
    activateSession: id => activations.push(id), renderWorkspace() {}, renderTabs() {}, fitWorkspace() {},
    saveWorkspace: () => persisted.push(true), toast: message => errors.push(message),
  });
  vm.runInContext(production, context);
  return { context, state, workspace, calls, activations, persisted, errors, button };
}
test('restoration requires confirmation, skips deleted hosts and restores the saved names, pane positions and active session', async () => {
  const f = fixture(); await f.context.restoreWorkspace();
  assert.deepEqual(f.calls.map(([kind, host]) => [kind, host]), [['local',null],['connect','host']]);
  assert.equal(f.calls[0][2].customName, '日本語'); assert.equal(f.calls[1][2].customName, 'Việt');
  assert.deepEqual([...f.workspace.slots], ['s1','s0',null,null]);
  assert.equal(f.workspace.size, 4); assert.equal(f.workspace.focus, 0);
  assert.deepEqual(f.activations, ['s1']); assert.equal(f.context.previousWorkspace, null);
  assert.equal(f.context.restoringWorkspace, false); assert.equal(f.button.disabled, false);
});
test('cancelling restoration starts no sessions and preserves the saved workspace', async () => {
  const f = fixture({ approved: false }); await f.context.restoreWorkspace();
  assert.equal(f.calls.length, 0); assert.equal(f.persisted.length, 0);
  assert.ok(f.context.previousWorkspace); assert.equal(f.context.restoringWorkspace, false);
});
test('a session closed during restoration leaves an empty pane rather than a stale session ID', async () => {
  const f = fixture({ closeFirst: true }); await f.context.restoreWorkspace();
  assert.deepEqual([...f.workspace.slots], ['s1',null,null,null]);
  assert.deepEqual(f.activations, ['s1']);
});

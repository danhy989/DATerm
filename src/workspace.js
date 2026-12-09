/* Layout owns session IDs, never terminal processes or their data. */
(function (root) {
  'use strict';
  class Workspace {
    constructor() { this.size = 1; this.slots = [null]; this.focus = 0; }
    place(id, slot) {
      if (slot < 0 || slot >= this.size) return;
      const previous = this.slots.indexOf(id);
      if (previous >= 0) this.slots[previous] = this.slots[slot];
      this.slots[slot] = id; this.focus = slot;
    }
    activate(id, available) {
      if (!available.includes(id)) return;
      const existing = this.slots.indexOf(id);
      if (existing >= 0) { this.focus = existing; return; }
      const empty = this.slots.indexOf(null);
      this.place(id, empty >= 0 ? empty : this.focus);
    }
    resize(size, available, active) {
      if (![1, 2, 4].includes(size)) return;
      const ordered = [...new Set([active, ...this.slots, ...available])].filter(id => id && available.includes(id));
      this.size = size; this.slots = Array.from({ length: size }, (_, index) => ordered[index] || null); this.focus = 0;
    }
    remove(id, available) {
      this.slots = this.slots.map(entry => entry === id ? null : entry);
      for (let slot = 0; slot < this.size; slot++) if (!this.slots[slot]) this.slots[slot] = available.find(entry => !this.slots.includes(entry)) || null;
    }
  }
  function snapshot(sessions, workspace, active) {
    const retained = [...sessions.values()].filter(session => !session.temporary && ['local', 'connect', 'sftp', 'tunnel'].includes(session.kind)).slice(0, 100);
    return {
      version: 1, size: workspace.size,
      sessions: retained.map(session => ({ kind: session.kind, hostID: session.kind === 'local' ? null : session.hostID, name: session.customName || '' })),
      slots: workspace.slots.map(id => retained.findIndex(session => session.id === id)),
      active: retained.findIndex(session => session.id === active),
    };
  }
  function readSnapshot(source) {
    if (!source) return null;
    const value = JSON.parse(source);
    if (value?.version !== 1 || ![1, 2, 4].includes(value.size) || !Array.isArray(value.sessions) || value.sessions.length > 100 || !Array.isArray(value.slots) || value.slots.length !== value.size || !Number.isInteger(value.active) || value.active < -1 || value.active >= value.sessions.length) throw new Error('Workspace đã lưu không hợp lệ.');
    if (value.sessions.some(entry => !entry || !['local', 'connect', 'sftp', 'tunnel'].includes(entry.kind) || (entry.kind !== 'local' && typeof entry.hostID !== 'string') || typeof entry.name !== 'string' || entry.name.length > 120 || /[\x00-\x1f\x7f]/.test(entry.name))) throw new Error('Workspace đã lưu không hợp lệ.');
    if (value.slots.some(index => !Number.isInteger(index) || index < -1 || index >= value.sessions.length) || new Set(value.slots.filter(index => index >= 0)).size !== value.slots.filter(index => index >= 0).length) throw new Error('Workspace đã lưu không hợp lệ.');
    // Project only known fields: saved terminal output and credentials are never restored.
    return { version: 1, size: value.size, sessions: value.sessions.map(({ kind, hostID, name }) => ({ kind, hostID: kind === 'local' ? null : hostID, name })), slots: [...value.slots], active: value.active };
  }
  function moveTab(ids, source, target, after = false) {
    if (source === target || !ids.includes(source) || !ids.includes(target)) return [...ids];
    const ordered = ids.filter(id => id !== source);
    ordered.splice(ordered.indexOf(target) + (after ? 1 : 0), 0, source);
    return ordered;
  }
  root.DATermWorkspace = { Workspace, snapshot, readSnapshot, moveTab };
})(globalThis);

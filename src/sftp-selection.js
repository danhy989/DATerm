/* Selection belongs to one confirmed directory and only its visible entries. */
(function (root) {
  'use strict';
  const eligible = entry => ['file','directory','symlink'].includes(entry.kind) && typeof entry.name === 'string' && entry.name.length > 0 && entry.name !== '.' && entry.name !== '..' && !/[\x00-\x1f\x7f-\x9f/]/.test(entry.name);
  class Selection {
    constructor() { this.path = null; this.selected = new Map(); this.anchor = null; this.visible = []; }
    reconcile(path, visible) {
      if (this.path !== path) { this.selected.clear(); this.anchor = null; }
      this.path = path; this.visible = visible.filter(eligible);
      const current = new Map(this.visible.map(entry => [entry.name,entry]));
      for (const [name,kind] of this.selected) if (current.get(name)?.kind !== kind) this.selected.delete(name);
      if (!current.has(this.anchor)) this.anchor = null;
    }
    clear() { this.selected.clear(); this.anchor = null; }
    set(name, checked, range = false) {
      const index = this.visible.findIndex(entry => entry.name === name); if (index < 0) return;
      const anchor = this.visible.findIndex(entry => entry.name === this.anchor);
      const entries = range && anchor >= 0 ? this.visible.slice(Math.min(index,anchor),Math.max(index,anchor)+1) : [this.visible[index]];
      const next = new Map(this.selected);
      for (const entry of entries) { if (checked) next.set(entry.name,entry.kind); else next.delete(entry.name); }
      this.replace(next); this.anchor = name;
    }
    all(checked) { this.replace(checked ? new Map(this.visible.map(entry => [entry.name,entry.kind])) : new Map()); this.anchor = null; }
    replace(next) { if (next.size > 1000) throw Error('Chọn tối đa 1000 mục. Hãy lọc danh sách trước.'); this.selected = next; }
    snapshot() { return this.visible.filter(entry => this.selected.has(entry.name)).map(entry => ({name:entry.name,kind:entry.kind})); }
  }
  root.DATermSftpSelection = {Selection,eligible};
})(globalThis);

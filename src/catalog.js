/* Local navigation preferences contain host IDs only, never credentials or terminal data. */
(function (root) {
  'use strict';
  class Catalog {
    constructor(storage) {
      this.storage = storage;
      let value;
      try { value = JSON.parse(storage.getItem('daterm.catalog') || '{}'); } catch { /* Start with defaults. */ }
      const strings = list => Array.isArray(list) ? [...new Set(list.filter(id => typeof id === 'string' && id.length <= 512))].slice(0, 5000) : [];
      this.favorites = new Set(strings(value?.favorites));
      this.recent = strings(value?.recent).slice(0, 20);
      this.collapsed = new Set(strings(value?.collapsed));
      this.mode = ['all', 'favorites', 'recent'].includes(value?.mode) ? value.mode : 'all';
    }
    save() {
      try {
        this.storage.setItem('daterm.catalog', JSON.stringify({ favorites: [...this.favorites], recent: this.recent, collapsed: [...this.collapsed], mode: this.mode }));
        return true;
      } catch { return false; }
    }
    toggleFavorite(id) { this.favorites.has(id) ? this.favorites.delete(id) : this.favorites.add(id); }
    opened(id) { this.recent = [id, ...this.recent.filter(entry => entry !== id)].slice(0, 20); }
    hosts(hosts) {
      if (this.mode === 'favorites') return hosts.filter(host => this.favorites.has(host.id));
      if (this.mode === 'recent') {
        const indexed = new Map(hosts.map(host => [host.id, host]));
        return this.recent.map(id => indexed.get(id)).filter(Boolean);
      }
      return hosts;
    }
  }
  const groupParts = value => value.split('/').map(part => part.trim()).filter(Boolean);
  function members(hosts, source) {
    const prefix = groupParts(source);
    return hosts.filter(host => {
      const parts = groupParts(host.group || '');
      return prefix.length ? prefix.every((part, index) => part === parts[index]) : !parts.length;
    });
  }
  function movePlan(hosts, source, destination) {
    const prefix = groupParts(source), target = groupParts(destination);
    if (JSON.stringify(prefix) === JSON.stringify(target) || prefix.length && prefix.every((part, index) => part === target[index])) throw new Error('Chọn nhóm đích khác và không nằm trong chính nhánh đang di chuyển.');
    const plan = members(hosts, source).map(host => ({ id: host.id, name: host.name, group: [...target, ...groupParts(host.group || '').slice(prefix.length)].join('/') }));
    if ([destination, ...plan.map(host => host.group)].some(path => [...path].length > 120 || /[\p{Cc}]/u.test(path))) throw new Error('Đường dẫn nhóm tối đa 120 ký tự và không có ký tự điều khiển.');
    return plan;
  }
  function tree(hosts, emptyGroup) {
    const root = { children: new Map(), hosts: [], count: 0 };
    for (const host of hosts) {
      let parent = root;
      const parts = (host.group || '').split('/').map(part => part.trim()).filter(Boolean);
      if (!parts.length) parts.push(emptyGroup);
      const path = [];
      for (const name of parts) {
        path.push(name);
        // Include a discriminator so an actual group named like the translated fallback stays distinct.
        const key = host.group?.split('/').some(part => part.trim()) ? JSON.stringify([true, ...path]) : '[false]';
        if (!parent.children.has(key)) parent.children.set(key, { name, key, children: new Map(), hosts: [], count: 0 });
        parent = parent.children.get(key); parent.count++;
      }
      parent.hosts.push(host);
    }
    function sort(branch) {
      branch.hosts.sort((a, b) => a.name.localeCompare(b.name));
      branch.children = [...branch.children.values()].sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
      branch.children.forEach(sort);
      return branch;
    }
    return sort(root).children;
  }
  root.DATermCatalog = { Catalog, tree, groupParts, members, movePlan };
})(globalThis);

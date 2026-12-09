(function (root) {
  'use strict';
  const key = 'daterm.snippets';
  const usageKey = 'daterm.snippetUsage';
  const frequentLimit = 8;
  const statsId = entry => `${entry.source}:${entry.id}`;
  const canInsert = command => Boolean(command.trim()) && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(command);
  const searchText = text => text.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replaceAll('đ', 'd');
  const invalidTemplate = 'Dùng {{ten}} làm đối số riêng trong một lệnh shell POSIX, ví dụ: grep -F -e {{mau}} -- {{tep}}.';
  const placeholder = /^\{\{([a-z][a-z0-9_]{0,31})\}\}$/i;
  function parameterNames(template) {
    if (!canInsert(template)) throw new Error(invalidTemplate);
    const executable = /^[a-z0-9_./+-]+(?= +)/i.exec(template.trim());
    if (!executable) throw new Error(invalidTemplate);
    const text = template.trim();
    const word = / +([a-z0-9_./:=,+@%~-]+|'[^'{}]*'|"[^"`$!\\{}]*"|\{\{[a-z][a-z0-9_]{0,31}\}\})(?= |$)/iy;
    const names = new Set();
    word.lastIndex = executable[0].length;
    while (word.lastIndex < text.length) {
      const argument = word.exec(text);
      if (!argument) throw new Error(invalidTemplate);
      const match = placeholder.exec(argument[1]);
      if (match) names.add(match[1]);
    }
    if (!names.size || names.size > 8) throw new Error(invalidTemplate);
    return [...names];
  }
  const shellArgument = value => /^[a-z0-9_./:=,+@%-]+$/i.test(value)
    ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  function compose(template, fields, values) {
    const args = new Map();
    for (const field of fields) {
      const value = values[field.name];
      if (typeof value !== 'string' || value.length > 1024 || !canInsert(value)
        || (field.type === 'minutes' && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 525600))) return null;
      const argument = field.type === 'minutes' ? `${Number(value)} minutes ago`
        : field.type === 'relativeDirectory' && !/^(?:\.|\/)/.test(value) ? './' + value : value;
      args.set(field.name, shellArgument(argument));
    }
    let complete = true;
    const command = template.replace(/\{\{([a-z][a-z0-9_]{0,31})\}\}/gi, (_, name) => {
      if (args.has(name)) return args.get(name);
      complete = false;
      return '';
    });
    return complete && command.length <= 16384 ? command : null;
  }
  function validate(name, command, parameterized = false) {
    if (typeof name !== 'string' || !name.trim() || name.length > 120) return 'Tên lệnh mẫu phải từ 1 đến 120 ký tự.';
    if (typeof command !== 'string' || !command.trim() || command.length > 16384 || command.includes('\0')) return 'Lệnh mẫu phải từ 1 đến 16384 ký tự, không chứa NUL.';
    if (parameterized) {
      try { parameterNames(command); } catch { return invalidTemplate; }
    }
    return '';
  }
  class Library {
    constructor(storage) {
      this.storage = storage;
      const data = JSON.parse(storage.getItem(key) || '[]');
      if (!Array.isArray(data) || data.length > 100 || new Set(data.map(entry => entry?.id)).size !== data.length || data.some(entry => !entry || typeof entry.id !== 'string' || !entry.id || validate(entry.name, entry.command, entry.parameterized === true))) throw new Error('Kho lệnh mẫu bị lỗi. Dữ liệu hiện có chưa bị ghi đè.');
      this.entries = data.map(({ id, name, command, parameterized }) => ({ id, name, command, ...(parameterized === true ? { parameterized } : {}) }));
    }
    save(entry) {
      const problem = validate(entry.name, entry.command, entry.parameterized);
      if (problem) throw new Error(problem);
      if (typeof entry.id !== 'string' || !entry.id) throw new Error('ID lệnh mẫu không hợp lệ.');
      const existing = this.entries.some(item => item.id === entry.id);
      if (!existing && this.entries.length >= 100) throw new Error('Kho hỗ trợ tối đa 100 lệnh mẫu.');
      const value = { id: entry.id, name: entry.name.trim(), command: entry.command };
      if (entry.parameterized) value.parameterized = true;
      this.write(existing ? this.entries.map(item => item.id === entry.id ? value : item) : [...this.entries, value]);
    }
    remove(id) { this.write(this.entries.filter(item => item.id !== id)); }
    write(entries) {
      this.storage.setItem(key, JSON.stringify(entries));
      this.entries = entries;
    }
  }

  class Usage {
    constructor(storage, entries) {
      this.storage = storage;
      this.stats = new Map();
      const saved = JSON.parse(storage.getItem(usageKey) || '{}');
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Không đọc được thống kê lệnh mẫu.');
      for (const entry of entries) {
        const id = statsId(entry);
        const stat = saved[id];
        if (stat && Number.isSafeInteger(stat.count) && stat.count >= 0 && Number.isSafeInteger(stat.lastUsed) && stat.lastUsed >= 0 && typeof stat.pinned === 'boolean') {
          this.stats.set(id, { count: stat.count, lastUsed: stat.lastUsed, pinned: stat.pinned });
        }
      }
    }
    get(entry) { return this.stats.get(statsId(entry)) || { count: 0, lastUsed: 0, pinned: false }; }
    record(entry, now = Date.now()) {
      const stat = this.get(entry);
      this.write(entry, { ...stat, count: Math.min(stat.count + 1, Number.MAX_SAFE_INTEGER), lastUsed: now });
    }
    togglePin(entry) {
      const stat = this.get(entry);
      if (!stat.pinned && [...this.stats.values()].filter(item => item.pinned).length >= frequentLimit) throw new Error('Chỉ có thể ghim tối đa 8 lệnh mẫu.');
      this.write(entry, { ...stat, pinned: !stat.pinned });
    }
    remove(entry) {
      if (this.stats.has(statsId(entry))) this.write(entry, null);
    }
    write(entry, stat) {
      const next = new Map(this.stats);
      if (stat && (stat.count || stat.pinned)) next.set(statsId(entry), stat);
      else next.delete(statsId(entry));
      this.storage.setItem(usageKey, JSON.stringify(Object.fromEntries(next)));
      this.stats = next;
    }
    frequent(entries) {
      return entries.map(entry => ({ entry, ...this.get(entry) }))
        .filter(stat => stat.pinned || stat.count)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.count - a.count || b.lastUsed - a.lastUsed)
        .slice(0, frequentLimit)
        .map(stat => stat.entry);
    }
  }
  root.DATermSnippets = { Library, Usage, canInsert, compose, parameterNames, searchText, validate };
})(globalThis);

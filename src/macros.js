/* Timed terminal input macros. Nothing is recorded or persisted implicitly. */
(function (root) {
  'use strict';
  const key = 'daterm.macros';
  const limits = { steps: 2000, characters: 65536, delay: 10000, duration: 300000, entries: 100 };
  function validate(name, steps) {
    if (typeof name !== 'string' || !name.trim() || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) return 'Tên macro phải từ 1 đến 120 ký tự, không chứa ký tự điều khiển.';
    if (!Array.isArray(steps) || !steps.length || steps.length > limits.steps) return 'Macro phải có từ 1 đến 2000 bước.';
    let characters = 0, duration = 0;
    for (const step of steps) {
      if (!step || typeof step.data !== 'string' || !step.data.length || !Number.isInteger(step.delay) || step.delay < 0 || step.delay > limits.delay) return 'Mỗi bước macro cần nội dung và thời gian chờ từ 0 đến 10000 ms.';
      characters += step.data.length; duration += step.delay;
    }
    if (characters > limits.characters || duration > limits.duration) return 'Macro hỗ trợ tối đa 65536 ký tự và 5 phút phát.';
    return '';
  }
  const project = entry => ({ id: entry.id, name: entry.name.trim(), steps: entry.steps.map(({ data, delay }) => ({ data, delay })) });
  class Library {
    constructor(storage) {
      this.storage = storage;
      let entries;
      try { entries = JSON.parse(storage.getItem(key) || '[]'); } catch { throw new Error('Kho macro bị lỗi. Dữ liệu hiện có chưa bị ghi đè.'); }
      if (!Array.isArray(entries) || entries.length > limits.entries || new Set(entries.map(entry => entry?.id)).size !== entries.length || entries.some(entry => !entry || typeof entry.id !== 'string' || !entry.id || validate(entry.name, entry.steps))) throw new Error('Kho macro bị lỗi. Dữ liệu hiện có chưa bị ghi đè.');
      this.entries = entries.map(project);
    }
    save(entry) {
      const problem = validate(entry.name, entry.steps);
      if (problem) throw new Error(problem);
      if (typeof entry.id !== 'string' || !entry.id) throw new Error('ID macro không hợp lệ.');
      const existing = this.entries.some(item => item.id === entry.id);
      if (!existing && this.entries.length >= limits.entries) throw new Error('Kho hỗ trợ tối đa 100 macro.');
      const value = project(entry);
      this.write(existing ? this.entries.map(item => item.id === entry.id ? value : item) : [...this.entries, value]);
    }
    remove(id) { this.write(this.entries.filter(entry => entry.id !== id)); }
    write(entries) { this.storage.setItem(key, JSON.stringify(entries)); this.entries = entries; }
  }
  class Recorder {
    constructor(now = () => performance.now()) { this.now = now; this.started = now(); this.previous = null; this.steps = []; this.characters = 0; }
    append(data) {
      const current = this.now();
      if (typeof data !== 'string' || !data) return;
      if (current - this.started > limits.duration || this.steps.length >= limits.steps || this.characters + data.length > limits.characters) throw new Error('Đã đạt giới hạn ghi macro.');
      const delay = this.previous === null ? 0 : Math.min(limits.delay, Math.max(0, Math.round(current - this.previous)));
      this.steps.push({ data, delay }); this.characters += data.length; this.previous = current;
    }
  }
  function describe(data) {
    return JSON.stringify(data).slice(1, -1);
  }
  function wait(delay, signal) {
    return new Promise(resolve => {
      if (signal.aborted) return resolve();
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, delay); signal.addEventListener('abort', finish, { once: true });
    });
  }
  async function play(entry, { targets, isAlive, write, signal, onProgress = () => {}, sleep = wait }) {
    const problem = validate(entry.name, entry.steps); if (problem) throw new Error(problem);
    const steps = project(entry).steps;
    let active = [...new Set(targets)], completed = 0;
    for (const step of steps) {
      if (signal.aborted) break;
      active = active.filter(isAlive); if (!active.length) break;
      await sleep(step.delay, signal);
      if (signal.aborted) break;
      active = active.filter(isAlive); if (!active.length) break;
      for (const target of active) {
        if (signal.aborted) break;
        if (isAlive(target)) await new Promise((resolve, reject) => {
          // Cancellation releases the UI even if a native write is still waiting.
          // A write already in flight cannot be recalled; no later steps are sent.
          const abort = () => { signal.removeEventListener('abort', abort); resolve(); };
          const settle = callback => value => { signal.removeEventListener('abort', abort); callback(value); };
          signal.addEventListener('abort', abort, { once: true });
          Promise.resolve().then(() => { if (!signal.aborted && isAlive(target)) return write(target, step.data, signal); }).then(settle(resolve), settle(reject));
          if (signal.aborted) abort();
        });
      }
      if (signal.aborted) break;
      completed++; onProgress(completed, steps.length);
    }
    return { completed, total: steps.length, cancelled: signal.aborted, remainingTargets: active.length };
  }
  root.DATermMacros = { Library, Recorder, validate, describe, play, limits: { ...limits } };
})(globalThis);

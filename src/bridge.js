'use strict';
(function () {
  const tauri = window.__TAURI__;
  const sessionActions = new Set(['local', 'connect', 'sftp', 'tunnel', 'upload', 'download']);
  const inputQueues = new Map();
  let listeners;
  async function request(action, payload = {}, onEvent) {
    if (!tauri) throw new Error('Hãy mở ứng dụng DATerm để thực hiện thao tác này.');
    if (action === 'ready') {
      listeners ||= Promise.all([
        tauri.event.listen('app-action', event => window.appAction?.(event.payload)),
        tauri.event.listen('request-exit', () => window.requestAppExit?.()),
        ...['enter', 'over', 'drop', 'leave'].map(type =>
          tauri.event.listen(`tauri://drag-${type}`, event => window.nativeFileDrop?.({ ...event.payload, type }))),
      ]);
      await listeners;
    }
    if (sessionActions.has(action)) {
      const channel = new tauri.core.Channel();
      channel.onmessage = event => onEvent ? onEvent(event) : window.nativeEvent?.(event);
      return tauri.core.invoke('start_session', { kind: action, payload, onEvent: channel });
    }
    if (action === 'checkForUpdates') {
      const progress = new tauri.core.Channel();
      if (onEvent) progress.onmessage = onEvent;
      return tauri.core.invoke('check_and_update', { progress });
    }
    return tauri.core.invoke('dispatch', { action, payload });
  }
  function send(action, payload = {}, { signal } = {}) {
    // Preserve input order across Rust worker threads, including long pastes.
    if (action === 'input') {
      const previous = inputQueues.get(payload.id) || Promise.resolve();
      const next = previous.catch(() => {}).then(() => signal?.aborted ? false : request(action, payload));
      inputQueues.set(payload.id, next);
      next.catch(error => window.nativeEvent?.({ type: 'error', message: String(error) })).finally(() => {
        if (inputQueues.get(payload.id) === next) inputQueues.delete(payload.id);
      });
      return next;
    } else {
      request(action, payload).catch(error => window.nativeEvent?.({ type: 'error', message: String(error) }));
    }
  }
  window.DATermBridge = { request, send };
})();

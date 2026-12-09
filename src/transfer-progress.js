/* Exact SFTP payload counters; decimal u64 values never pass through Number. */
(() => {
  const MAX = (1n << 64n) - 1n;
  function counter(value) {
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return null;
    const parsed = BigInt(value); return parsed <= MAX ? parsed : null;
  }
  function update(previous, event) {
    const completed = counter(event.completed), total = counter(event.total);
    if (completed === null || total === null || completed > total || !['transferring','complete'].includes(event.phase)
      || typeof event.bytesPerSecond !== 'number' || !Number.isFinite(event.bytesPerSecond) || event.bytesPerSecond < 0
      || (event.phase === 'complete' && completed !== total)) return previous;
    if (previous && (event.total !== previous.total || completed < BigInt(previous.completed) || previous.phase === 'complete')) return previous;
    return {completed:event.completed,total:event.total,bytesPerSecond:event.bytesPerSecond,phase:event.phase,
      percent:total ? Number(completed * 10000n / total) / 100 : event.phase === 'complete' ? 100 : 0};
  }
  globalThis.DATermTransferProgress = {update};
})();

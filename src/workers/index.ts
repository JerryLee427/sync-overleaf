export { sha256Bytes, sha256Blob, equalBytes, HASH_CHUNK_SIZE, SMALL_HASH_LIMIT } from './hash';

/** Owned by the extension Window. Never sends a filesystem handle to a page. */
export function createHashWorkerClient() {
  const worker = new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' });
  let sequence = 0;
  let disposed = false;
  const pending = new Map<number, { resolve: (hash: string) => void; reject: (error: Error) => void; cleanup: () => void }>();
  const rejectAll = (error: Error) => {
    for (const item of pending.values()) { item.cleanup(); item.reject(error); }
    pending.clear();
  };
  worker.onmessage = (event: MessageEvent<{ id: number; sha256?: string; error?: string }>) => {
    const item = pending.get(event.data.id);
    if (!item) return;
    pending.delete(event.data.id);
    item.cleanup();
    if (/^[a-f0-9]{64}$/.test(event.data.sha256 ?? '')) item.resolve(event.data.sha256!);
    else item.reject(new Error('Hash worker failed'));
  };
  worker.onerror = () => { disposed = true; worker.terminate(); rejectAll(new Error('Hash worker failed')); };
  return {
    hash(blob: Blob, signal?: AbortSignal): Promise<string> {
      if (disposed) return Promise.reject(new Error('Hash worker disposed'));
      if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const cancel = () => {
          pending.delete(id);
          signal?.removeEventListener('abort', cancel);
          reject(new DOMException('Cancelled', 'AbortError'));
        };
        signal?.addEventListener('abort', cancel, { once: true });
        pending.set(id, { resolve, reject, cleanup: () => signal?.removeEventListener('abort', cancel) });
        try { worker.postMessage({ id, blob }); }
        catch { pending.delete(id); signal?.removeEventListener('abort', cancel); reject(new Error('Cannot start hash task')); }
      });
    },
    dispose() { disposed = true; worker.terminate(); rejectAll(new Error('Hash worker disposed')); },
  };
}

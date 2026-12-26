import type { FileEntry, FileSnapshot, Result, SyncError } from '../../shared/contracts';
import { equalBytes, sha256Blob, sha256Bytes, HASH_CHUNK_SIZE } from '../../workers/hash';
import { createHashWorkerClient, SMALL_HASH_LIMIT } from '../../workers';
import { validateLocalPath } from './path';
import type {
  AccessMode, CheckedWriteReceipt, CheckedWriteRequest, FileObserverConstructor,
  LocalAdapter, LocalAdapterOptions, LocalDirectoryHandle, LocalFileHandle, LocalWatch, LocalWatchEvent,
} from './types';
export * from './types';
export { validateLocalPath } from './path';
export { scanStableLocalProject } from './scan';

function fail<T>(code: string, message: string, path?: string, retryable = false): Result<T> {
  return { ok: false, error: { code, message, ...(path ? { path } : {}), retryable } };
}
function mapError(error: unknown, path?: string): SyncError {
  const name = error instanceof Error ? error.name : '';
  const code = name === 'NotAllowedError' || name === 'SecurityError' ? 'permission-required'
    : name === 'NotFoundError' ? 'not-found'
    : name === 'AbortError' ? 'cancelled'
    : name === 'QuotaExceededError' ? 'quota-exceeded' : 'local-io-failed';
  return { code, message: code === 'not-found' ? 'The requested file no longer exists' : 'Local filesystem operation failed', ...(path ? { path } : {}), retryable: code !== 'not-found' };
}

/** Invoke directly inside a user click handler. No permission is requested during restoration. */
export async function selectLocalRoot(options: {
  picker?: (options: { mode: 'readwrite' }) => Promise<LocalDirectoryHandle>;
} = {}): Promise<Result<LocalDirectoryHandle>> {
  const picker = options.picker ?? (globalThis as unknown as {
    showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<LocalDirectoryHandle>;
  }).showDirectoryPicker?.bind(globalThis);
  if (!picker) return fail('unsupported', 'Directory picker is unavailable in this Window');
  // Do not await any work before invoking the picker: transient activation is required.
  try { return { ok: true, value: await picker({ mode: 'readwrite' }) }; }
  catch (error) { return { ok: false, error: mapError(error) }; }
}

function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
  return a.path === b.path && a.sha256 === b.sha256 && a.size === b.size
    && a.lastModified === b.lastModified && equalBytes(a.bytes, b.bytes);
}

export function createLocalAdapter(rootHandle: LocalDirectoryHandle, options: LocalAdapterOptions = {}): LocalAdapter {
  const maxFileBytes = options.maxFileBytes ?? 100 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 10_000;
  const retries = options.stableReadRetries ?? 2;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0 || !Number.isSafeInteger(maxEntries)
    || maxEntries < 1 || !Number.isSafeInteger(retries) || retries < 0 || retries > 10) throw new RangeError('Invalid local adapter limits');
  let hashWorker: ReturnType<typeof createHashWorkerClient> | undefined;
  const hashBlob = options.hashBlob ?? ((blob: Blob, signal?: AbortSignal) => {
    if (blob.size > SMALL_HASH_LIMIT && typeof Worker !== 'undefined') {
      if (!hashWorker) {
        try { hashWorker = createHashWorkerClient(); } catch { /* Worker unavailable: bounded main-thread fallback. */ }
      }
      if (hashWorker) return hashWorker.hash(blob, signal);
    }
    return sha256Blob(blob, signal);
  });
  let disposed = false;
  const watches = new Set<LocalWatch>();
  const writes = new Set<string>();
  const check = (signal?: AbortSignal) => {
    if (disposed || signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  };
  const queryAccess = async (mode: AccessMode = 'readwrite'): Promise<Result<PermissionState>> => {
    if (disposed) return fail('disposed', 'Local adapter has been disposed');
    try { return { ok: true, value: await rootHandle.queryPermission({ mode }) }; }
    catch (error) { return { ok: false, error: mapError(error) }; }
  };
  const requireAccess = async (mode: AccessMode): Promise<Result<void>> => {
    const access = await queryAccess(mode);
    return access.ok && access.value === 'granted' ? { ok: true, value: undefined }
      : access.ok ? fail('permission-required', 'Return to the console and grant directory access') : access;
  };
  const resolveFile = async (path: string): Promise<Result<LocalFileHandle>> => {
    const valid = validateLocalPath(path);
    if (!valid.ok) return valid;
    try {
      let directory = rootHandle;
      for (const part of valid.value.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create: false });
      const file = await directory.getFileHandle(valid.value.at(-1)!, { create: false });
      const resolved = await rootHandle.resolve(file);
      if (!resolved || resolved.join('/') !== path) return fail('unsafe-entry', 'Entry identity is outside the selected root or ambiguous', path);
      return { ok: true, value: file };
    } catch (error) { return { ok: false, error: mapError(error, path) }; }
  };
  const capture = async (handle: LocalFileHandle, path: string, signal?: AbortSignal): Promise<FileSnapshot> => {
    check(signal);
    const file = await handle.getFile();
    if (file.size > maxFileBytes) throw Object.assign(new Error('File exceeds configured read budget'), { name: 'FileLimitError' });
    const bytes = new Uint8Array(file.size);
    for (let offset = 0; offset < file.size; offset += HASH_CHUNK_SIZE) {
      check(signal);
      bytes.set(new Uint8Array(await file.slice(offset, offset + HASH_CHUNK_SIZE).arrayBuffer()), offset);
    }
    const sha256 = await hashBlob(new Blob([bytes.buffer]), signal);
    check(signal);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid content digest');
    return { path, bytes, size: bytes.length, lastModified: file.lastModified, sha256 };
  };
  const readFile: LocalAdapter['readFile'] = async (path, readOptions = {}) => {
    const valid = validateLocalPath(path);
    if (!valid.ok) return valid;
    const access = await requireAccess('read');
    if (!access.ok) return access;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const handle = await resolveFile(path);
      if (!handle.ok) return handle;
      try {
        const first = await capture(handle.value, path, readOptions.signal);
        const latestHandle = await resolveFile(path); // Handles can be replaced by an editor's atomic save.
        if (!latestHandle.ok) return latestHandle;
        const second = await capture(latestHandle.value, path, readOptions.signal);
        if (sameSnapshot(first, second)) return { ok: true, value: second };
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'FileLimitError') return fail('file-too-large', 'File exceeds the configured read budget', path);
        if (name !== 'NotReadableError' && name !== 'InvalidStateError') return { ok: false, error: mapError(error, path) };
      }
    }
    return fail('snapshot-unstable', 'File keeps changing; revalidate before syncing', path, true);
  };
  const listTree: LocalAdapter['listTree'] = async (listOptions = {}) => {
    const access = await requireAccess('read');
    if (!access.ok) return access;
    const entries: FileEntry[] = [];
    const collisions = new Map<string, string>();
    let visited = 0;
    const walk = async (directory: LocalDirectoryHandle, prefix: string): Promise<Result<void>> => {
      for await (const [name, handle] of directory.entries()) {
        check(listOptions.signal);
        if (++visited > maxEntries) return fail('tree-too-large', 'Directory exceeds the configured entry budget');
        const path = prefix ? `${prefix}/${name}` : name;
        if (name.includes('/') || name !== handle.name) return fail('unsafe-entry', 'Ambiguous directory entry', path);
        const valid = validateLocalPath(path);
        if (!valid.ok) return valid;
        const resolved = await rootHandle.resolve(handle);
        if (!resolved || resolved.join('/') !== path) return fail('unsafe-entry', 'Cannot verify entry inside the selected root', path);
        const entry: FileEntry = { path, kind: handle.kind };
        if (listOptions.include && !listOptions.include(entry)) continue;
        // Detection only. Never change the actual path or collapse identities.
        const collisionKey = path.normalize('NFC').toLowerCase();
        const previous = collisions.get(collisionKey);
        if (previous && previous !== path) return fail('path-collision', `Portable path collision with ${previous}`, path);
        collisions.set(collisionKey, path);
        if (handle.kind === 'directory') {
          entries.push(entry);
          const nested = await walk(handle, path);
          if (!nested.ok) return nested;
        } else if (handle.kind === 'file') {
          const file = await handle.getFile();
          entries.push({ ...entry, size: file.size, lastModified: file.lastModified });
        } else return fail('unsupported-entry', 'Only ordinary files and directories are supported', path);
      }
      return { ok: true, value: undefined };
    };
    try {
      const result = await walk(rootHandle, '');
      check(listOptions.signal);
      return result.ok ? { ok: true, value: entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) } : result;
    } catch (error) { return { ok: false, error: mapError(error) }; }
  };
  const writeFileChecked = async (request: CheckedWriteRequest): Promise<Result<CheckedWriteReceipt>> => {
    const { path, expected, operationId, signal } = request;
    const valid = validateLocalPath(path);
    if (!valid.ok) return valid;
    if (!operationId || expected.path !== path || expected.size !== expected.bytes.length
      || sha256Bytes(expected.bytes) !== expected.sha256) return fail('invalid-snapshot', 'A valid captured target snapshot and operation ID are required', path);
    if (request.bytes.length > maxFileBytes) return fail('file-too-large', 'Write exceeds the configured file budget', path);
    if (writes.has(path)) return fail('write-in-progress', 'Another local write is active for this file', path, true);
    writes.add(path);
    let writable: Awaited<ReturnType<LocalFileHandle['createWritable']>> | undefined;
    let closed = false;
    // Take copies before crossing async boundaries so a caller cannot mutate the intent.
    const target = request.bytes.slice();
    const before = { ...expected, bytes: expected.bytes.slice() };
    try {
      const access = await requireAccess('readwrite');
      if (!access.ok) return access;
      const current = await readFile(path, { signal });
      if (!current.ok) return current;
      if (!sameSnapshot(before, current.value)) return fail('local-changed', 'Local file changed since planning', path, true);
      check(signal);
      const backup = await request.backup({ ...current.value, bytes: current.value.bytes.slice() }, operationId);
      if (!backup.ok) return backup;
      if (!backup.value.backupId) return fail('backup-required', 'Durable backup receipt is required', path);
      const recheck = await readFile(path, { signal });
      if (!recheck.ok) return recheck;
      if (!sameSnapshot(before, recheck.value)) return fail('local-changed', 'Local file changed while its backup was saved', path, true);
      const handle = await resolveFile(path);
      if (!handle.ok) return handle;
      writable = await handle.value.createWritable({ keepExistingData: false });
      // createWritable can itself yield to an external save. Abort the temporary writer if detected.
      const finalCheck = await readFile(path, { signal });
      if (!finalCheck.ok) return finalCheck;
      if (!sameSnapshot(before, finalCheck.value)) return fail('local-changed', 'Local file changed before writing', path, true);
      check(signal);
      await writable.write(target);
      check(signal);
      await writable.close();
      closed = true;
      const after = await readFile(path, { signal });
      if (!after.ok) return after;
      if (after.value.sha256 !== sha256Bytes(target) || !equalBytes(after.value.bytes, target)) {
        return fail('write-verification-failed', 'Written content could not be confirmed; keep the backup and revalidate', path, true);
      }
      return { ok: true, value: { snapshot: after.value, backupId: backup.value.backupId, atomicAcrossEditors: false } };
    } catch (error) { return { ok: false, error: mapError(error, path) }; }
    finally {
      if (writable && !closed) { try { await writable.abort(); } catch { /* The original failure remains authoritative. */ } }
      writes.delete(path);
    }
  };
  const watch: LocalAdapter['watch'] = async (callback, watchOptions = {}) => {
    const access = await requireAccess('read');
    if (!access.ok) return access;
    if (disposed) return fail('disposed', 'Local adapter has been disposed');
    if (watchOptions.signal?.aborted) return fail('cancelled', 'Watch was cancelled');
    const interval = watchOptions.pollIntervalMs ?? 5_000;
    const backgroundInterval = watchOptions.backgroundPollIntervalMs ?? 30_000;
    const fullInterval = watchOptions.fullRevalidationIntervalMs ?? 600_000;
    if (!Number.isFinite(interval) || interval < 1 || !Number.isFinite(backgroundInterval) || backgroundInterval < 1 || !Number.isFinite(fullInterval) || fullInterval < 1) return fail('invalid-options', 'Polling intervals must be positive');
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fullTimer: ReturnType<typeof setInterval> | undefined;
    let observer: InstanceType<FileObserverConstructor> | undefined;
    let prior: string | undefined;
    const emit = (event: Result<LocalWatchEvent>) => {
      if (stopped || disposed) return;
      try { callback(event); } catch { /* Consumer exceptions must not strand a live observer. */ }
    };
    const hint = (source: LocalWatchEvent['source']) => emit({ ok: true, value: { source, needsRevalidation: true } });
    const visibility = () => { if (typeof document === 'undefined' || document.visibilityState === 'visible') hint('resume'); };
    const watchHandle: LocalWatch = {
      mode: 'poll',
      dispose() {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        if (fullTimer !== undefined) clearInterval(fullTimer);
        observer?.disconnect();
        watchOptions.signal?.removeEventListener('abort', watchHandle.dispose);
        globalThis.removeEventListener?.('pageshow', visibility);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibility);
        watches.delete(watchHandle);
      },
    };
    watches.add(watchHandle);
    watchOptions.signal?.addEventListener('abort', watchHandle.dispose, { once: true });
    globalThis.addEventListener?.('pageshow', visibility);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', visibility);
    const poll = async () => {
      if (stopped || disposed) return;
      const tree = await listTree({ signal: watchOptions.signal });
      if (stopped || disposed) return;
      if (!tree.ok) { prior = undefined; emit(tree); }
      else {
        const fingerprint = JSON.stringify(tree.value);
        if (fingerprint !== prior) hint('poll');
        prior = fingerprint;
      }
      // Slow scans schedule the next scan after completion, never overlap.
      if (!stopped && !disposed) timer = setTimeout(() => { void poll(); }, typeof document !== 'undefined' && document.hidden ? backgroundInterval : interval);
    };
    const ctor = options.observerConstructor === undefined
      ? (typeof window !== 'undefined' ? (window as unknown as { FileSystemObserver?: FileObserverConstructor }).FileSystemObserver : undefined)
      : options.observerConstructor;
    if (ctor) {
      try {
        observer = new ctor(() => hint('observer'));
        await observer.observe(rootHandle, { recursive: true });
        if (stopped || disposed) { observer.disconnect(); watchHandle.dispose(); return fail('cancelled', 'Watch was cancelled'); }
        watchHandle.mode = 'observer';
      } catch { observer?.disconnect(); observer = undefined; }
    }
    if (stopped || disposed) { watchHandle.dispose(); return fail('cancelled', 'Watch was cancelled'); }
    if (watchHandle.mode === 'poll') void poll();
    if (!stopped && !disposed) fullTimer = setInterval(() => hint('resume'), fullInterval);
    return { ok: true, value: watchHandle };
  };
  return {
    rootName: rootHandle.name, queryAccess,
    async requestAccess(mode = 'readwrite') {
      if (disposed) return fail('disposed', 'Local adapter has been disposed');
      // The explicit caller's click supplies user activation. This is never invoked on restore.
      try { return { ok: true, value: await rootHandle.requestPermission({ mode }) }; }
      catch (error) { return { ok: false, error: mapError(error) }; }
    },
    listTree, readFile, writeFileChecked, watch,
    dispose() { disposed = true; hashWorker?.dispose(); for (const watcher of [...watches]) watcher.dispose(); },
  };
}

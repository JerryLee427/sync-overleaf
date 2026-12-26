import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalAdapter, selectLocalRoot, validateLocalPath, scanStableLocalProject } from '../../../src/adapters/local';
import type { FileSnapshot, Result } from '../../../src/shared/contracts';
import { sha256Blob, sha256Bytes, createHashWorkerClient } from '../../../src/workers';
import { FakeDirectory } from './fakes';

function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(result.error.code); return result.value; }
const decode = (snapshot: FileSnapshot) => new TextDecoder().decode(snapshot.bytes);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('local safety and stable reads', () => {
  it.each(['', '/root', '../x', 'a/../b', './x', 'a//b', 'a\\b', 'C:/x', 'x\0y', 'a/'])('rejects unsafe path %j before I/O', async (path) => {
    expect(validateLocalPath(path).ok).toBe(false);
    const root = new FakeDirectory();
    const resolve = vi.spyOn(root, 'getFileHandle');
    expect((await createLocalAdapter(root).readFile(path)).ok).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });
  it('calls the picker synchronously with readwrite and reports cancellation', async () => {
    const root = new FakeDirectory();
    const picker = vi.fn(async () => root);
    const promise = selectLocalRoot({ picker });
    expect(picker).toHaveBeenCalledWith({ mode: 'readwrite' });
    expect(value(await promise)).toBe(root);
    const denied = await selectLocalRoot({ picker: async () => { throw new DOMException('cancel', 'AbortError'); } });
    expect(denied).toMatchObject({ ok: false, error: { code: 'cancelled' } });
  });
  it('restores by querying permission and never implicitly requests it', async () => {
    const root = new FakeDirectory(); root.permission = 'prompt';
    const adapter = createLocalAdapter(root);
    expect(value(await adapter.queryAccess())).toBe('prompt');
    expect(await adapter.listTree()).toMatchObject({ ok: false, error: { code: 'permission-required' } });
    expect(root.requests).toBe(0);
    await adapter.requestAccess(); expect(root.requests).toBe(1);
  });
  it('recursively enumerates ordinary files and rejects unreadable trees rather than empty success', async () => {
    const root = new FakeDirectory(); root.file('main.tex', 'hello'); root.directory('figures').file('a.jpg', 'bytes');
    const adapter = createLocalAdapter(root);
    expect(value(await adapter.listTree()).map((entry) => entry.path)).toEqual(['figures', 'figures/a.jpg', 'main.tex']);
    root.entryFailure = true;
    expect(await adapter.listTree()).toMatchObject({ ok: false, error: { code: 'permission-required' } });
  });
  it.each([['A.tex', 'a.tex'], ['é.tex', 'e\u0301.tex']])('detects portable collisions without renaming %s', async (a, b) => {
    const root = new FakeDirectory(); root.file(a, 'a'); root.file(b, 'b');
    expect(await createLocalAdapter(root).listTree()).toMatchObject({ ok: false, error: { code: 'path-collision' } });
  });
  it('does not enter excluded directories and checks entry identity', async () => {
    const root = new FakeDirectory(); const hidden = root.directory('.git'); hidden.entryFailure = true; root.file('main.tex', 'a');
    expect(value(await createLocalAdapter(root).listTree({ include: (entry) => entry.path !== '.git' })).map((entry) => entry.path)).toEqual(['main.tex']);
    root.unsafe = root.children.get('main.tex');
    expect(await createLocalAdapter(root).readFile('main.tex')).toMatchObject({ ok: false, error: { code: 'unsafe-entry' } });
  });
  it('detects content changes even with identical size and mtime and retries to a stable snapshot', async () => {
    const root = new FakeDirectory(); const file = root.file('main.tex', 'aaa');
    file.onRead = (current) => { if (current.reads === 2) current.bytes = new TextEncoder().encode('bbb'); };
    const snapshot = value(await createLocalAdapter(root).readFile('main.tex'));
    expect(decode(snapshot)).toBe('bbb'); expect(file.reads).toBe(4);
  });
  it('reopens handles after atomic saves and never reads a detached identity as the latest snapshot', async () => {
    const root = new FakeDirectory(); const old = root.file('main.tex', 'aaa');
    old.onRead = () => { root.file('main.tex', 'bbb'); };
    expect(decode(value(await createLocalAdapter(root).readFile('main.tex')))).toBe('bbb');
  });
  it('bounds unstable reads and enforces file/entry budgets and cancellation', async () => {
    const root = new FakeDirectory(); const file = root.file('main.tex', 'aaa');
    file.onRead = (current) => { current.bytes = new TextEncoder().encode(current.reads % 2 ? 'aaa' : 'bbb'); };
    expect(await createLocalAdapter(root, { stableReadRetries: 1 }).readFile('main.tex')).toMatchObject({ ok: false, error: { code: 'snapshot-unstable' } });
    expect(await createLocalAdapter(root, { maxFileBytes: 1 }).readFile('main.tex')).toMatchObject({ ok: false, error: { code: 'file-too-large' } });
    root.file('other', 'a');
    expect(await createLocalAdapter(root, { maxEntries: 1 }).listTree()).toMatchObject({ ok: false, error: { code: 'tree-too-large' } });
    const signal = AbortSignal.abort();
    expect(await createLocalAdapter(root).readFile('main.tex', { signal })).toMatchObject({ ok: false, error: { code: 'cancelled' } });
  });
  it('revalidates project content after enumeration even when file metadata does not change', async () => {
    const root = new FakeDirectory(); const file = root.file('main.tex', 'aaa');
    file.onRead = (current) => { if (current.reads === 5) current.bytes = new TextEncoder().encode('bbb'); };
    const adapter = createLocalAdapter(root);
    const scan = value(await scanStableLocalProject(adapter));
    expect(scan.snapshots).toHaveLength(1); expect(decode(scan.snapshots[0]!)).toBe('bbb'); expect(scan.atomicAcrossEditors).toBe(false);
    expect(await scanStableLocalProject(adapter, { maxTotalBytes: 1 })).toMatchObject({ ok: false, error: { code: 'project-too-large' } });
    adapter.dispose();
  });
  it('returns project-unstable after bounded full rechecks and never converts permission failure into missing files', async () => {
    const root = new FakeDirectory(); const file = root.file('main.tex', 'aaa');
    file.onRead = (current) => { if (current.reads % 5 === 0) current.bytes = new TextEncoder().encode(new TextDecoder().decode(current.bytes) === 'aaa' ? 'bbb' : 'aaa'); };
    const adapter = createLocalAdapter(root, { stableReadRetries: 0 });
    expect(await scanStableLocalProject(adapter, { retries: 0 })).toMatchObject({ ok: false, error: { code: 'project-unstable' } });
    root.permission = 'denied'; expect(await scanStableLocalProject(adapter)).toMatchObject({ ok: false, error: { code: 'permission-required' } }); adapter.dispose();
  });
});

describe('checked writes retain captured content', () => {
  async function setup() { const root = new FakeDirectory(); const file = root.file('main.tex', 'old'); const adapter = createLocalAdapter(root); return { root, file, adapter, expected: value(await adapter.readFile('main.tex')) }; }
  it('saves the exact old bytes before writing and confirms the new bytes', async () => {
    const { file, adapter, expected } = await setup();
    const result = await adapter.writeFileChecked({ path: 'main.tex', expected, bytes: new TextEncoder().encode('new'), operationId: 'op',
      backup: async (snapshot) => { expect(decode(snapshot)).toBe('old'); expect(file.writes).toBe(0); return { ok: true, value: { backupId: 'backup' } }; } });
    expect(decode(value(result).snapshot)).toBe('new'); expect(value(result).atomicAcrossEditors).toBe(false);
  });
  it('does not write when the backup fails', async () => {
    const { file, adapter, expected } = await setup();
    expect(await adapter.writeFileChecked({ path: 'main.tex', expected, bytes: new Uint8Array([1]), operationId: 'op', backup: async () => ({ ok: false, error: { code: 'backup-capacity', message: 'full' } }) })).toMatchObject({ ok: false, error: { code: 'backup-capacity' } });
    expect(file.writes).toBe(0); expect(new TextDecoder().decode(file.bytes)).toBe('old');
  });
  it.each(['before', 'backup', 'create'] as const)('stops when an editor saves %s the write', async (timing) => {
    const { file, adapter, expected } = await setup(); const mutate = () => { file.bytes = new TextEncoder().encode('user'); };
    if (timing === 'before') mutate(); if (timing === 'create') file.onCreate = mutate;
    const backup = vi.fn(async () => { if (timing === 'backup') mutate(); return { ok: true as const, value: { backupId: 'b' } }; });
    expect(await adapter.writeFileChecked({ path: 'main.tex', expected, bytes: new Uint8Array([1]), operationId: 'op', backup })).toMatchObject({ ok: false, error: { code: 'local-changed' } });
    expect(file.writes).toBe(0); expect(new TextDecoder().decode(file.bytes)).toBe('user');
    if (timing === 'before') expect(backup).not.toHaveBeenCalled(); if (timing === 'create') expect(file.aborts).toBe(1);
  });
  it('reports post-write races and does not automatically restore the backup', async () => {
    const { file, adapter, expected } = await setup(); file.onClose = () => { file.bytes = new TextEncoder().encode('user'); };
    expect(await adapter.writeFileChecked({ path: 'main.tex', expected, bytes: new Uint8Array([1]), operationId: 'op', backup: async () => ({ ok: true, value: { backupId: 'b' } }) })).toMatchObject({ ok: false, error: { code: 'write-verification-failed' } });
    expect(new TextDecoder().decode(file.bytes)).toBe('user'); expect(file.writes).toBe(1);
  });
  it.each(['write', 'close'] as const)('aborts the writer on %s failure and retains old content', async (failure) => {
    const { file, adapter, expected } = await setup(); file.failure = failure;
    expect((await adapter.writeFileChecked({ path: 'main.tex', expected, bytes: new Uint8Array([1]), operationId: 'op', backup: async () => ({ ok: true, value: { backupId: 'b' } }) })).ok).toBe(false);
    expect(file.aborts).toBe(1); expect(new TextDecoder().decode(file.bytes)).toBe('old');
  });
});

describe('watch lifecycle and hashing', () => {
  it('releases polling and reports permission failures without deletion events', async () => {
    vi.useFakeTimers(); const root = new FakeDirectory(); root.file('main.tex', 'a'); const adapter = createLocalAdapter(root, { observerConstructor: null });
    const callback = vi.fn(); const watcher = value(await adapter.watch(callback, { pollIntervalMs: 100 }));
    await vi.advanceTimersByTimeAsync(0); expect(callback).toHaveBeenCalledWith({ ok: true, value: { source: 'poll', needsRevalidation: true } });
    root.permission = 'denied'; await vi.advanceTimersByTimeAsync(100);
    expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false }));
    const count = callback.mock.calls.length; watcher.dispose(); await vi.advanceTimersByTimeAsync(1000);
    expect(callback).toHaveBeenCalledTimes(count); expect(vi.getTimerCount()).toBe(0);
  });
  it('detects a Window observer and releases it; failed observer setup falls back', async () => {
    let emit: (() => void) | undefined; const disconnect = vi.fn();
    class Observer { constructor(callback: (records: unknown[]) => void) { emit = () => callback([]); } async observe() {} disconnect = disconnect; }
    const adapter = createLocalAdapter(new FakeDirectory(), { observerConstructor: Observer }); const callback = vi.fn();
    const watcher = value(await adapter.watch(callback)); expect(watcher.mode).toBe('observer'); emit!(); expect(callback).toHaveBeenCalled();
    adapter.dispose(); expect(disconnect).toHaveBeenCalledTimes(1); const count = callback.mock.calls.length; emit!(); expect(callback).toHaveBeenCalledTimes(count);
    vi.useFakeTimers(); class Broken extends Observer { override async observe() { throw new Error('unsupported root'); } }
    const fallback = createLocalAdapter(new FakeDirectory(), { observerConstructor: Broken });
    expect(value(await fallback.watch(() => {})).mode).toBe('poll'); fallback.dispose(); expect(vi.getTimerCount()).toBe(0);
  });
  it('emits periodic full revalidation hints despite unchanged polling metadata and releases all timers', async () => {
    vi.useFakeTimers(); const root = new FakeDirectory(); const file = root.file('main.tex', 'aaa'); const adapter = createLocalAdapter(root, { observerConstructor: null });
    const callback = vi.fn(); const watch = value(await adapter.watch(callback, { pollIntervalMs: 100, fullRevalidationIntervalMs: 500 }));
    await vi.advanceTimersByTimeAsync(0); file.bytes = new TextEncoder().encode('bbb'); await vi.advanceTimersByTimeAsync(500);
    expect(callback).toHaveBeenLastCalledWith({ ok: true, value: { source: 'resume', needsRevalidation: true } }); watch.dispose(); expect(vi.getTimerCount()).toBe(0);
  });
  it('does not leak a watch when disposal happens during the asynchronous permission check', async () => {
    const root = new FakeDirectory(); let finish: ((state: PermissionState) => void) | undefined;
    vi.spyOn(root, 'queryPermission').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const adapter = createLocalAdapter(root, { observerConstructor: null }); const watch = adapter.watch(() => {}); adapter.dispose(); finish!('granted');
    expect(await watch).toMatchObject({ ok: false, error: { code: 'disposed' } });
  });
  it('hashes empty, small and multi-chunk blobs consistently and cancels', async () => {
    expect(sha256Bytes(new Uint8Array())).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    for (const size of [3, 5 * 1024 * 1024 + 7]) {
      const bytes = new Uint8Array(size).fill(42);
      expect(await sha256Blob(new Blob([bytes.buffer]))).toBe(sha256Bytes(bytes));
    }
    await expect(sha256Blob(new Blob(['abc']), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('rejects worker tasks on disposal and ignores cancelled/late replies', async () => {
    let instance: StubWorker;
    class StubWorker {
      onmessage: ((event: MessageEvent) => void) | undefined; onerror: (() => void) | undefined;
      terminate = vi.fn(); postMessage = vi.fn(); constructor() { instance = this; }
    }
    vi.stubGlobal('Worker', StubWorker);
    const client = createHashWorkerClient(); const controller = new AbortController(); const pending = client.hash(new Blob(['abc']), controller.signal);
    controller.abort(); await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    instance!.onmessage?.({ data: { id: 1, sha256: 'a'.repeat(64) } } as MessageEvent);
    const next = client.hash(new Blob(['abc'])); client.dispose(); await expect(next).rejects.toThrow('disposed'); expect(instance!.terminate).toHaveBeenCalled();
  });
});

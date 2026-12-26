import type { FileEntry, FileSnapshot, Result } from '../../shared/contracts';
import { equalBytes } from '../../workers/hash';
import type { LocalAdapter } from './types';

/** Repeated checks detect ongoing changes, not an atomic project snapshot across external editors. */
export async function scanStableLocalProject(adapter: LocalAdapter, options: {
  signal?: AbortSignal;
  include?: (entry: FileEntry) => boolean;
  retries?: number;
  maxTotalBytes?: number;
} = {}): Promise<Result<{ entries: FileEntry[]; snapshots: FileSnapshot[]; atomicAcrossEditors: false }>> {
  const retries = options.retries ?? 2;
  const maxTotalBytes = options.maxTotalBytes ?? 100 * 1024 * 1024;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 10 || !Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) return { ok: false, error: { code: 'invalid-options', message: 'Invalid stable scan limits' } };
  const readOptions = options.signal ? { signal: options.signal } : {};
  const treeOptions = { ...readOptions, ...(options.include ? { include: options.include } : {}) };
  for (let attempt = 0; attempt <= retries; attempt++) {
    const before = await adapter.listTree(treeOptions);
    if (!before.ok) return before;
    const snapshots: FileSnapshot[] = [];
    let changed = false;
    let totalBytes = 0;
    for (const entry of before.value) {
      if (entry.kind !== 'file') continue;
      if (totalBytes + (entry.size ?? 0) > maxTotalBytes) return { ok: false, error: { code: 'project-too-large', message: 'Project exceeds the configured stable-scan memory budget' } };
      const snapshot = await adapter.readFile(entry.path, readOptions);
      if (!snapshot.ok) {
        if (snapshot.error.code === 'not-found' || snapshot.error.code === 'snapshot-unstable') { changed = true; break; }
        return snapshot;
      }
      totalBytes += snapshot.value.size;
      if (totalBytes > maxTotalBytes) return { ok: false, error: { code: 'project-too-large', message: 'Project exceeds the configured stable-scan memory budget' } };
      snapshots.push(snapshot.value);
    }
    if (changed) continue;
    const after = await adapter.listTree(treeOptions);
    if (!after.ok) return after;
    if (JSON.stringify(before.value) !== JSON.stringify(after.value)) continue;
    for (const snapshot of snapshots) {
      const reread = await adapter.readFile(snapshot.path, readOptions);
      if (!reread.ok) {
        if (reread.error.code === 'not-found' || reread.error.code === 'snapshot-unstable') { changed = true; break; }
        return reread;
      }
      if (snapshot.sha256 !== reread.value.sha256 || snapshot.lastModified !== reread.value.lastModified || !equalBytes(snapshot.bytes, reread.value.bytes)) { changed = true; break; }
    }
    if (!changed) {
      const finalTree = await adapter.listTree(treeOptions);
      if (!finalTree.ok) return finalTree;
      if (JSON.stringify(finalTree.value) === JSON.stringify(after.value)) return { ok: true, value: { entries: finalTree.value, snapshots, atomicAcrossEditors: false } };
    }
  }
  return { ok: false, error: { code: 'project-unstable', message: 'Project is changing; its connection has not been verified', retryable: true } };
}

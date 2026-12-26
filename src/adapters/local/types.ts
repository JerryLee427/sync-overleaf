import type { FileEntry, FileSnapshot, Result } from '../../shared/contracts';

export type AccessMode = 'read' | 'readwrite';
export interface LocalHandle {
  name: string;
  kind: 'file' | 'directory';
  queryPermission(options: { mode: AccessMode }): Promise<PermissionState>;
  requestPermission(options: { mode: AccessMode }): Promise<PermissionState>;
  isSameEntry(other: LocalHandle): Promise<boolean>;
}
export interface LocalFileHandle extends LocalHandle {
  kind: 'file';
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<{
    write(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  }>;
}
export interface LocalDirectoryHandle extends LocalHandle {
  kind: 'directory';
  entries(): AsyncIterableIterator<[string, LocalDirectoryHandle | LocalFileHandle]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<LocalDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<LocalFileHandle>;
  resolve(other: LocalHandle): Promise<string[] | null>;
}
export interface LocalAdapterOptions {
  maxFileBytes?: number;
  maxEntries?: number;
  stableReadRetries?: number;
  /** Injectable worker hashing. Main-thread incremental hashing remains a fallback. */
  hashBlob?: (blob: Blob, signal?: AbortSignal) => Promise<string>;
  observerConstructor?: FileObserverConstructor | null;
}
export interface FileObserver {
  observe(handle: LocalDirectoryHandle, options: { recursive: boolean }): Promise<void>;
  disconnect(): void;
}
export type FileObserverConstructor = new (callback: (records: unknown[]) => void) => FileObserver;
export interface LocalWatchEvent {
  source: 'observer' | 'poll' | 'resume';
  /** The event is a hint; callers must reread content and must not infer deletion. */
  needsRevalidation: true;
}
export interface LocalWatchOptions {
  pollIntervalMs?: number;
  backgroundPollIntervalMs?: number;
  fullRevalidationIntervalMs?: number;
  signal?: AbortSignal;
}
export interface LocalWatch {
  mode: 'observer' | 'poll';
  dispose(): void;
}
export interface CheckedWriteRequest {
  path: string;
  expected: FileSnapshot;
  bytes: Uint8Array;
  operationId: string;
  /** Must finish a durable backup transaction; failure prevents any file write. */
  backup(snapshot: FileSnapshot, operationId: string): Promise<Result<{ backupId: string }>>;
  signal?: AbortSignal;
}
export interface CheckedWriteReceipt {
  snapshot: FileSnapshot;
  backupId: string;
  atomicAcrossEditors: false;
}
export interface LocalAdapter {
  readonly rootName: string;
  queryAccess(mode?: AccessMode): Promise<Result<PermissionState>>;
  requestAccess(mode?: AccessMode): Promise<Result<PermissionState>>;
  listTree(options?: { signal?: AbortSignal | undefined; include?: (entry: FileEntry) => boolean }): Promise<Result<FileEntry[]>>;
  readFile(path: string, options?: { signal?: AbortSignal | undefined }): Promise<Result<FileSnapshot>>;
  writeFileChecked(request: CheckedWriteRequest): Promise<Result<CheckedWriteReceipt>>;
  watch(callback: (event: Result<LocalWatchEvent>) => void, options?: LocalWatchOptions): Promise<Result<LocalWatch>>;
  dispose(): void;
}

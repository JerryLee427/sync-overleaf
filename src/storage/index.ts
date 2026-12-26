import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import type { Result, FileSnapshot, BindingRecord } from '../shared/contracts';
import { validateLocalPath } from '../adapters/local/path';
import { equalBytes, sha256Bytes } from '../workers/hash';
import { detectPathCollisions } from '../core';
import type { BackupRecord, BaselineInput, FileBaseline, JournalOperation, OperationIntent, RepositoryOptions, StoredBinding, SyncRepository } from './types';
export * from './types';

interface ContentRecord { hash: string; bytes: Uint8Array; size: number }
interface RepositorySchema extends DBSchema {
  bindings: { key: string; value: StoredBinding };
  files: { key: [string, string]; value: FileBaseline; indexes: { 'by-binding': string } };
  contents: { key: string; value: ContentRecord };
  operations: { key: string; value: JournalOperation; indexes: { 'by-binding': string; 'by-file': [string, string] } };
  backups: { key: string; value: BackupRecord; indexes: { 'by-binding': string; 'by-file': [string, string] } };
}
type StoreName = 'bindings' | 'files' | 'contents' | 'operations' | 'backups';
type WriteTransaction = IDBPTransaction<RepositorySchema, StoreName[], 'readwrite'>;
class RepositoryFailure extends Error { constructor(readonly code: string, message: string) { super(message); } }
function demand(condition: unknown, code: string, message: string): asserts condition { if (!condition) throw new RepositoryFailure(code, message); }
const hashValid = (hash: unknown): hash is string => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
const terminal = (op: JournalOperation) => op.phase === 'committed' || op.phase === 'failed';
function errorResult<T>(error: unknown): Result<T> {
  if (error instanceof RepositoryFailure) return { ok: false, error: { code: error.code, message: error.message } };
  const name = error instanceof Error ? error.name : '';
  return { ok: false, error: { code: name === 'QuotaExceededError' ? 'quota-exceeded' : name === 'DataCloneError' ? 'handle-not-persistable' : 'storage-failed', message: 'Persistent storage failed; no success can be assumed', retryable: true } };
}
function validateSnapshot(snapshot: FileSnapshot): void {
  demand(validateLocalPath(snapshot.path).ok, 'unsafe-path', 'Unsafe snapshot path');
  demand(snapshot.size === snapshot.bytes.length && hashValid(snapshot.sha256) && sha256Bytes(snapshot.bytes) === snapshot.sha256, 'invalid-snapshot', 'Snapshot content and hash do not match');
}
function comparableHash(kind: 'text' | 'binary', bytes: Uint8Array, policy: BindingRecord['contentPolicy'], logicalText?: string, lineEnding?: string): string {
  if (kind === 'text') {
    demand(typeof logicalText === 'string' && (lineEnding === 'lf' || lineEnding === 'crlf'), 'text-baseline-required', 'Text baselines require full logical text and local line endings');
    demand(!logicalText!.includes('\r') && !logicalText!.startsWith('\uFEFF'), 'unsupported-text', 'Logical text must use LF with no BOM');
    const serialized = new TextEncoder().encode(lineEnding === 'crlf' ? logicalText!.replace(/\n/g, '\r\n') : logicalText!);
    demand(equalBytes(bytes, serialized), 'invalid-text-content', 'Logical text cannot recreate the captured local bytes');
    // TextEncoder rejects no lone surrogate; ensure the supplied logical text itself round-trips.
    demand(new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(logicalText!)) === logicalText, 'unsupported-text', 'Logical text must be valid Unicode');
    if (policy === 'utf8-lf') return sha256Bytes(new TextEncoder().encode(logicalText!));
  }
  return sha256Bytes(bytes);
}

/** Empty/new DB is never evidence of a connected project. Missing baselines require re-verification. */
export async function openSyncRepository(options: RepositoryOptions = {}): Promise<Result<SyncRepository>> {
  const backupLimit = options.backupLimitBytes ?? 200 * 1024 * 1024;
  const versionLimit = options.completedVersionsPerFile ?? 20;
  if (!Number.isSafeInteger(backupLimit) || backupLimit < 0 || !Number.isSafeInteger(versionLimit) || versionLimit < 1) return errorResult(new RepositoryFailure('invalid-options', 'Invalid backup limits'));
  const now = options.now ?? Date.now;
  let db: IDBPDatabase<RepositorySchema>;
  let closed = false;
  try {
    let wasBlocked = false;
    let rejectBlocked: (error: Error) => void = () => {};
    const blocked = new Promise<never>((_resolve, reject) => { rejectBlocked = reject; });
    const opening = openDB<RepositorySchema>(options.name ?? 'overleaf-local-sync', 1, {
      upgrade(database, oldVersion) {
        if (oldVersion !== 0) throw new RepositoryFailure('unsupported-migration', 'Unknown schema migration; preserve the existing database');
        database.createObjectStore('bindings', { keyPath: 'binding.id' });
        const files = database.createObjectStore('files', { keyPath: ['bindingId', 'path'] });
        files.createIndex('by-binding', 'bindingId');
        database.createObjectStore('contents', { keyPath: 'hash' });
        const operations = database.createObjectStore('operations', { keyPath: 'id' });
        operations.createIndex('by-binding', 'bindingId');
        operations.createIndex('by-file', ['bindingId', 'path']);
        const backups = database.createObjectStore('backups', { keyPath: 'id' });
        backups.createIndex('by-binding', 'bindingId');
        backups.createIndex('by-file', ['bindingId', 'path']);
      },
      blocking() { closed = true; db?.close(); },
      terminated() { closed = true; },
      blocked() { wasBlocked = true; rejectBlocked(new RepositoryFailure('storage-blocked', 'Close the other database connection before upgrading')); },
    });
    void opening.then((connection) => { if (wasBlocked) connection.close(); }, () => {});
    db = await Promise.race([opening, blocked]);
    if (!['bindings', 'files', 'contents', 'operations', 'backups'].every((store) => db.objectStoreNames.contains(store as StoreName))) {
      db.close();
      throw new RepositoryFailure('schema-corrupt', 'Storage schema is incomplete; preserve data and reconnect after recovery');
    }
  } catch (error) { return errorResult(error); }

  const read = async <T>(fn: () => Promise<T>): Promise<Result<T>> => {
    try { demand(!closed, 'repository-closed', 'Repository is closed'); return { ok: true, value: await fn() }; }
    catch (error) { return errorResult(error); }
  };
  // Only IDB requests are awaited inside this callback; hashing and filesystem checks happen before it.
  const write = async <T>(stores: StoreName[], fn: (tx: WriteTransaction) => Promise<T>): Promise<Result<T>> => {
    let tx: WriteTransaction | undefined;
    try {
      demand(!closed, 'repository-closed', 'Repository is closed');
      tx = db.transaction(stores, 'readwrite');
      void tx.done.catch(() => {});
      const value = await fn(tx);
      await tx.done;
      return { ok: true, value };
    } catch (error) {
      try { tx?.abort(); } catch { /* Already complete/aborted. */ }
      if (tx) await tx.done.catch(() => {});
      return errorResult(error);
    }
  };
  const needOperation = async (tx: WriteTransaction, id: string, epoch: string): Promise<JournalOperation> => {
    const operation = await tx.objectStore('operations').get(id);
    demand(operation, 'operation-missing', 'No persisted operation intent exists');
    demand(operation!.ownerEpoch === epoch, 'stale-owner', 'Operation belongs to another coordinator epoch');
    return operation!;
  };
  const saveOperation = async (tx: WriteTransaction, operation: JournalOperation) => {
    operation.updatedAt = now();
    await tx.objectStore('operations').put(operation);
    return operation;
  };
  const backupMatches = async (tx: WriteTransaction, operation: JournalOperation, hash: string | undefined): Promise<boolean> => {
    for (const id of operation.backupIds) {
      const backup = await tx.objectStore('backups').get(id);
      if (backup && backup.operationId === operation.id && backup.contentHash === hash) {
        const content = await tx.objectStore('contents').get(backup.contentHash);
        demand(content && content.bytes.length === backup.size && sha256Bytes(content.bytes) === hash, 'content-corrupt', 'Required backup content was lost or corrupted; stop writing');
        return true;
      }
    }
    return false;
  };
  const advisorySpaceCheck = async (bytes: number) => {
    const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    const estimator = options.estimateStorage ?? (storage ? () => storage.estimate() : undefined);
    if (!estimator) return;
    const estimate = await estimator();
    if (estimate.quota !== undefined && estimate.usage !== undefined) demand(estimate.usage + bytes <= estimate.quota, 'quota-exceeded', 'Not enough browser storage for a durable backup');
  };
  const prepareBaseline = (binding: BindingRecord, input: BaselineInput, verifiedAt: number): { baseline: FileBaseline; content: ContentRecord } => {
    validateSnapshot(input.snapshot);
    demand(input.kind === 'text' || input.kind === 'binary', 'invalid-kind', 'Invalid baseline kind');
    const comparable = comparableHash(input.kind, input.snapshot.bytes, binding.contentPolicy, input.logicalText, input.localLineEnding);
    demand(input.remoteHash === comparable, 'baseline-not-verified', 'Both sides must independently match before saving a baseline');
    return {
      baseline: { bindingId: binding.id, path: input.snapshot.path, kind: input.kind, contentHash: input.snapshot.sha256,
        ...(input.logicalText !== undefined ? { logicalText: input.logicalText } : {}),
        ...(input.localLineEnding ? { localLineEnding: input.localLineEnding } : {}), remoteHash: input.remoteHash,
        ...(input.remoteRevision !== undefined ? { remoteRevision: input.remoteRevision } : {}), verifiedAt },
      content: { hash: input.snapshot.sha256, bytes: input.snapshot.bytes.slice(), size: input.snapshot.size },
    };
  };
  const pruneBackupsInTransaction = async (tx: WriteTransaction, bindingId: string): Promise<number> => {
    const backups = await tx.objectStore('backups').index('by-binding').getAll(bindingId);
    const operations = await tx.objectStore('operations').getAll();
    const byId = new Map(operations.map((op) => [op.id, op]));
    const groups = new Map<string, BackupRecord[]>();
    for (const backup of backups) {
      if (backup.pinned || byId.get(backup.operationId)?.phase !== 'committed') continue;
      const group = groups.get(backup.path) ?? [];
      group.push(backup);
      groups.set(backup.path, group);
    }
    const removed = new Set<string>();
    let count = 0;
    for (const group of groups.values()) {
      // Two sides can require different backups for one operation; retain both together.
      group.sort((a, b) => (byId.get(b.operationId)?.updatedAt ?? 0) - (byId.get(a.operationId)?.updatedAt ?? 0) || b.id.localeCompare(a.id));
      const retainedOperations = new Set<string>();
      for (const backup of group) {
        if (retainedOperations.has(backup.operationId) || retainedOperations.size < versionLimit) retainedOperations.add(backup.operationId);
        else { await tx.objectStore('backups').delete(backup.id); removed.add(backup.contentHash); count++; }
      }
    }
    const remaining = await tx.objectStore('backups').getAll();
    const files = await tx.objectStore('files').getAll();
    const refs = new Set([...remaining.map((backup) => backup.contentHash), ...files.map((file) => file.contentHash),
      ...operations.filter((operation) => !terminal(operation)).map((operation) => operation.contentHash)]);
    // Completed journal metadata remains, but does not pin every historical target forever.
    for (const hash of removed) if (!refs.has(hash)) await tx.objectStore('contents').delete(hash);
    return count;
  };
  const repository: SyncRepository = {
    async createVerifiedBinding(input) {
      try {
        const { binding, rootHandle, verification } = input;
        demand(binding.id && binding.project.origin && binding.project.projectId && rootHandle.kind === 'directory', 'invalid-binding', 'Binding and directory identity are required');
        demand(binding.mode === 'strict' || binding.mode === 'root-name-flexible', 'invalid-binding', 'Unknown connection mode');
        demand(binding.contentPolicy === 'utf8-lf' || binding.contentPolicy === 'byte-exact', 'invalid-binding', 'Unknown content policy');
        demand(binding.localRootName === rootHandle.name && (binding.mode !== 'strict' || rootHandle.name === binding.project.title), 'root-name-mismatch', 'Directory name does not satisfy the connection mode');
        demand(Number.isFinite(verification.verifiedAt) && verification.verifiedAt > 0 && verification.scopeFingerprint, 'verification-required', 'A completed scope verification is required');
        const prepared = input.baselines.map((baseline) => prepareBaseline(binding, baseline, verification.verifiedAt));
        demand(new Set(prepared.map((item) => item.baseline.path)).size === prepared.length, 'duplicate-path', 'Duplicate baseline paths rejected');
        const collisions = detectPathCollisions(prepared.map((item) => item.baseline.path));
        demand(collisions.ok && collisions.value.length === 0, 'path-collision', 'Baseline paths or ancestor directories collide on a portable filesystem');
        const existing = await db.getAll('bindings');
        for (const other of existing) {
          demand(other.binding.id !== binding.id, 'binding-exists', 'This binding already exists; reverify explicitly');
          const same = await rootHandle.isSameEntry(other.rootHandle);
          demand(!same, 'root-overlap', 'A local root cannot be shared across bindings');
          const below = await rootHandle.resolve(other.rootHandle);
          const above = await other.rootHandle.resolve(rootHandle);
          demand(!same && below === null && above === null, 'root-overlap', 'Local roots cannot be shared or nested across bindings');
        }
        const existingIds = existing.map((item) => item.binding.id).sort().join('\0');
        return write(['bindings', 'files', 'contents'], async (tx) => {
          const currentIds = (await tx.objectStore('bindings').getAllKeys()).sort().join('\0');
          demand(currentIds === existingIds, 'bindings-changed', 'Another binding was saved during verification; recheck directory identities');
          await tx.objectStore('bindings').add({ binding, rootHandle, verification });
          for (const item of prepared) {
            await tx.objectStore('contents').put(item.content);
            await tx.objectStore('files').add(item.baseline);
          }
        });
      } catch (error) { return errorResult(error); }
    },
    listBindings: () => read(() => db.getAll('bindings')),
    getBinding: (id) => read(async () => {
      const binding = await db.get('bindings', id);
      demand(binding, 'binding-missing', 'Binding is missing; reconnect and reverify');
      return binding!;
    }),
    readBaseline: (bindingId, path) => read(async () => {
      demand(validateLocalPath(path).ok, 'unsafe-path', 'Unsafe baseline path');
      const tx = db.transaction(['files', 'contents'], 'readonly');
      const baseline = await tx.objectStore('files').get([bindingId, path]);
      demand(baseline, 'baseline-missing', 'Baseline is missing; reconnect and reverify');
      const content = await tx.objectStore('contents').get(baseline!.contentHash);
      await tx.done;
      demand(content && content.size === content.bytes.length && sha256Bytes(content.bytes) === baseline!.contentHash, 'content-corrupt', 'Stored baseline is missing or corrupt; stop writing');
      return { baseline: baseline!, bytes: content!.bytes };
    }),
    listBaselines: (bindingId) => read(async () => {
      demand(await db.get('bindings', bindingId), 'binding-missing', 'Binding is missing; reconnect and reverify');
      return db.getAllFromIndex('files', 'by-binding', bindingId);
    }),
    async beginOperation(intent: OperationIntent) {
      try {
        demand(intent.id && intent.ownerEpoch && validateLocalPath(intent.path).ok && hashValid(intent.localBeforeHash) && hashValid(intent.remoteBeforeHash), 'invalid-intent', 'A complete safe operation intent is required');
        const binding = await db.get('bindings', intent.bindingId);
        demand(binding, 'binding-missing', 'Binding is missing; reconnect and reverify');
        demand(intent.kind === 'text' || intent.kind === 'binary', 'unsupported-operation', 'Structure operations need a separate preview-confirmed batch');
        const bytes = intent.targetBytes.slice();
        const targetHash = sha256Bytes(bytes);
        const remoteHash = comparableHash(intent.kind, bytes, binding!.binding.contentPolicy, intent.logicalText, intent.localLineEnding);
        const operation: JournalOperation = { id: intent.id, bindingId: intent.bindingId, path: intent.path, kind: intent.kind,
          ownerEpoch: intent.ownerEpoch, localBeforeHash: intent.localBeforeHash, remoteBeforeHash: intent.remoteBeforeHash,
          targetHash, contentHash: targetHash, targetRemoteHash: remoteHash,
          ...(intent.logicalText !== undefined ? { logicalText: intent.logicalText } : {}),
          ...(intent.localLineEnding ? { localLineEnding: intent.localLineEnding } : {}),
          phase: 'planned', createdAt: now(), updatedAt: now(), backupIds: [] };
        return write(['bindings', 'files', 'contents', 'operations'], async (tx) => {
          const previous = await tx.objectStore('operations').get(intent.id);
          if (previous) {
            const fields = ['bindingId', 'path', 'kind', 'ownerEpoch', 'localBeforeHash', 'remoteBeforeHash', 'targetHash', 'targetRemoteHash', 'logicalText', 'localLineEnding'] as const;
            demand(fields.every((field) => previous[field] === operation[field]), 'operation-id-reused', 'Operation ID cannot be reused for another intent');
            return previous; // Never reset phase or replay on a duplicate event.
          }
          demand(await tx.objectStore('bindings').get(intent.bindingId), 'binding-missing', 'Binding disappeared before the intent was saved');
          const baseline = await tx.objectStore('files').get([intent.bindingId, intent.path]);
          demand(baseline && baseline.kind === intent.kind, 'baseline-missing', 'No verified baseline exists for this file');
          const baseContent = await tx.objectStore('contents').get(baseline.contentHash);
          demand(baseContent && baseContent.bytes.length === baseContent.size && sha256Bytes(baseContent.bytes) === baseline.contentHash, 'content-corrupt', 'The common baseline was lost or corrupted; reconnect and reverify');
          const active = await tx.objectStore('operations').index('by-file').getAll([intent.bindingId, intent.path]);
          demand(!active.some((op) => !terminal(op)), 'operation-in-progress', 'This file already has a pending operation');
          await tx.objectStore('contents').put({ hash: targetHash, bytes, size: bytes.length });
          await tx.objectStore('operations').add(operation);
          return operation;
        });
      } catch (error) { return errorResult(error); }
    },
    async saveBackup(operationId, ownerEpoch, snapshot, source = 'local') {
      try {
        validateSnapshot(snapshot);
        const content: ContentRecord = { hash: snapshot.sha256, bytes: snapshot.bytes.slice(), size: snapshot.size };
        const backupId = `${operationId}:${source}:${content.hash}`;
        if (!await db.get('backups', backupId)) await advisorySpaceCheck(content.size);
        return write(['operations', 'backups', 'contents'], async (tx) => {
          const operation = await needOperation(tx, operationId, ownerEpoch);
          demand(!terminal(operation), 'invalid-phase', 'Cannot attach a backup to a completed operation');
          demand(snapshot.path === operation.path && (source === 'local' || source === 'remote')
            && snapshot.sha256 === (source === 'local' ? operation.localBeforeHash : operation.remoteBeforeHash), 'backup-mismatch', 'Backup does not match the captured version being replaced');
          const id = `${operationId}:${source}:${content.hash}`;
          const previous = await tx.objectStore('backups').get(id);
          if (previous) {
            const stored = await tx.objectStore('contents').get(previous.contentHash);
            demand(stored && stored.bytes.length === previous.size && sha256Bytes(stored.bytes) === previous.contentHash, 'content-corrupt', 'Existing backup content is missing or corrupt');
            return { backupId: id };
          }
          const backups = await tx.objectStore('backups').index('by-binding').getAll(operation.bindingId);
          demand(backups.reduce((sum, item) => sum + item.size, 0) + content.size <= backupLimit, 'backup-capacity', 'Backup capacity reached; export or prune completed versions before writing');
          await tx.objectStore('contents').put(content);
          await tx.objectStore('backups').add({ id, bindingId: operation.bindingId, path: operation.path, operationId, source, contentHash: content.hash, size: content.size, createdAt: now(), pinned: false });
          operation.backupIds.push(id);
          if (operation.phase === 'planned') operation.phase = 'backed-up';
          await saveOperation(tx, operation);
          return { backupId: id };
        });
      } catch (error) { return errorResult(error); }
    },
    markRemoteSubmitted: (id, epoch) => write(['operations', 'backups', 'contents'], async (tx) => {
      const operation = await needOperation(tx, id, epoch);
      if (operation.phase === 'remote-submitted') return operation;
      demand(operation.phase === 'backed-up', 'invalid-phase', 'Remote submission requires a persisted backup');
      demand(await backupMatches(tx, operation, operation.remoteBeforeHash), 'backup-required', 'The remote version must be durably backed up before submission');
      operation.phase = 'remote-submitted';
      operation.remoteEvidence = { operationId: id, state: 'submitted', description: 'Submission was journalled; server confirmation is still required' };
      return saveOperation(tx, operation);
    }),
    recordRemoteConfirmation: (id, epoch, evidence, remoteHash) => write(['operations'], async (tx) => {
      const operation = await needOperation(tx, id, epoch);
      demand(evidence.operationId === id && evidence.state === 'confirmed' && evidence.description && remoteHash === operation.targetRemoteHash, 'confirmation-required', 'Correlated remote confirmation and the expected content hash are required');
      const recoverableStop = ['paused', 'conflict'].includes(operation.phase) && !!operation.remoteEvidence;
      demand(recoverableStop || ['backed-up', 'remote-submitted', 'unconfirmed', 'remote-confirmed', 'local-written', 'verified', 'committed'].includes(operation.phase), 'invalid-phase', 'Confirmation cannot skip a durable operation intent and backup');
      if (operation.phase === 'committed' || operation.phase === 'verified' || operation.phase === 'local-written') {
        demand(operation.remoteConfirmedHash === remoteHash, 'confirmation-mismatch', 'Confirmed content differs');
        return operation;
      }
      operation.remoteEvidence = { ...evidence };
      operation.remoteConfirmedHash = remoteHash;
      operation.phase = 'remote-confirmed';
      return saveOperation(tx, operation);
    }),
    async recordLocalWritten(id, epoch, snapshot) {
      try {
        validateSnapshot(snapshot);
        return write(['operations', 'backups', 'contents'], async (tx) => {
          const operation = await needOperation(tx, id, epoch);
          demand(snapshot.path === operation.path && snapshot.sha256 === operation.targetHash, 'verification-mismatch', 'Local write snapshot does not match the planned target');
          if (['local-written', 'verified', 'committed'].includes(operation.phase)) return operation;
          demand(operation.phase === 'remote-confirmed' && operation.remoteEvidence?.state === 'confirmed', 'confirmation-required', 'Do not record a local completion before remote content is confirmed');
          demand(await backupMatches(tx, operation, operation.localBeforeHash), 'backup-required', 'The local version must be durably backed up before writing');
          operation.localWrittenHash = snapshot.sha256;
          operation.phase = 'local-written';
          return saveOperation(tx, operation);
        });
      } catch (error) { return errorResult(error); }
    },
    async verifyOperation(id, epoch, currentLocal, currentRemoteHash) {
      try {
        validateSnapshot(currentLocal);
        return write(['operations'], async (tx) => {
          const operation = await needOperation(tx, id, epoch);
          demand(['local-written', 'verified', 'committed'].includes(operation.phase), 'invalid-phase', 'Verification requires a recorded local completion');
          demand(currentLocal.path === operation.path && currentLocal.sha256 === operation.targetHash && currentRemoteHash === operation.targetRemoteHash
            && operation.localWrittenHash === operation.targetHash && operation.remoteConfirmedHash === currentRemoteHash && operation.remoteEvidence?.state === 'confirmed', 'verification-mismatch', 'Both confirmed sides must match the same planned target');
          if (operation.phase === 'committed') return operation;
          operation.phase = 'verified';
          return saveOperation(tx, operation);
        });
      } catch (error) { return errorResult(error); }
    },
    commitOperation: (id, epoch) => write(['operations', 'files', 'contents', 'backups'], async (tx) => {
      const operation = await needOperation(tx, id, epoch);
      demand(operation.phase === 'verified' || operation.phase === 'committed', 'confirmation-required', 'Baseline cannot advance until both sides are verified');
      const previous = await tx.objectStore('files').get([operation.bindingId, operation.path]);
      demand(previous, 'baseline-missing', 'Baseline was lost; reconnect and reverify');
      if (operation.phase === 'committed') {
        demand(previous!.contentHash === operation.contentHash, 'operation-superseded', 'A later operation has already advanced this baseline');
        return previous!;
      }
      demand(operation.remoteEvidence?.state === 'confirmed' && operation.localWrittenHash === operation.targetHash
        && operation.remoteConfirmedHash === operation.targetRemoteHash, 'confirmation-required', 'Persisted confirmation is incomplete');
      const content = await tx.objectStore('contents').get(operation.contentHash);
      demand(content && content.hash === operation.targetHash && content.bytes.length === content.size && sha256Bytes(content.bytes) === operation.targetHash, 'content-corrupt', 'Target content was lost or corrupted; cannot commit');
      const baseline: FileBaseline = { bindingId: operation.bindingId, path: operation.path, kind: operation.kind as 'text' | 'binary', contentHash: operation.contentHash,
        ...(operation.logicalText !== undefined ? { logicalText: operation.logicalText } : {}),
        ...(operation.localLineEnding ? { localLineEnding: operation.localLineEnding } : {}), remoteHash: operation.targetRemoteHash,
        ...(operation.remoteEvidence.revision !== undefined ? { remoteRevision: operation.remoteEvidence.revision } : {}), verifiedAt: now() };
      await tx.objectStore('files').put(baseline);
      operation.phase = 'committed';
      await saveOperation(tx, operation);
      await pruneBackupsInTransaction(tx, operation.bindingId);
      return baseline;
    }),
    stopOperation: (id, epoch, phase) => write(['operations'], async (tx) => {
      const operation = await needOperation(tx, id, epoch);
      demand(!terminal(operation), 'invalid-phase', 'Completed operations cannot be reopened');
      demand(['paused', 'conflict', 'unconfirmed', 'failed'].includes(phase), 'invalid-phase', 'Only stop states are accepted');
      if (phase === 'unconfirmed') demand(operation.phase === 'remote-submitted' || operation.phase === 'unconfirmed', 'invalid-phase', 'Only an ambiguous submission can be unconfirmed');
      // Marking a possible submission failed would allow a new intent to replay the same edit.
      if (phase === 'failed') demand(operation.remoteEvidence?.state !== 'submitted' && operation.remoteEvidence?.state !== 'unconfirmed', 'confirmation-required', 'Resolve ambiguous remote submission before replacing its intent');
      operation.phase = phase;
      return saveOperation(tx, operation);
    }),
    listRecoverableOperations: (bindingId) => read(async () => {
      const operations = bindingId ? await db.getAllFromIndex('operations', 'by-binding', bindingId) : await db.getAll('operations');
      return operations.filter((operation) => !terminal(operation)); // Never infer confirmation from browser restart.
    }),
    listBackups: (bindingId) => read(() => db.getAllFromIndex('backups', 'by-binding', bindingId)),
    exportBackup: (id) => read(async () => {
      const tx = db.transaction(['backups', 'contents'], 'readonly');
      const backup = await tx.objectStore('backups').get(id);
      demand(backup, 'backup-missing', 'Backup is missing');
      const content = await tx.objectStore('contents').get(backup!.contentHash);
      await tx.done;
      demand(content && sha256Bytes(content.bytes) === backup!.contentHash && content.bytes.length === backup!.size, 'content-corrupt', 'Backup content is missing or corrupt');
      return { backup: backup!, bytes: content!.bytes };
    }),
    pruneCompletedBackups: (bindingId) => write(['backups', 'operations', 'contents', 'files'], (tx) => pruneBackupsInTransaction(tx, bindingId)),
    close() { closed = true; db.close(); },
  };
  return { ok: true, value: repository };
}

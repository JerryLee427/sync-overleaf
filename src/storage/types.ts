import type { BindingRecord, FileKind, FileSnapshot, LineEnding, OperationRecord, Result, SaveEvidence } from '../shared/contracts';
import type { LocalDirectoryHandle } from '../adapters/local/types';

export interface BaselineInput {
  snapshot: FileSnapshot;
  kind: FileKind;
  /** Required for text: LF logical content, with the original local serialization retained. */
  logicalText?: string;
  localLineEnding?: LineEnding;
  /** Hash independently verified at the remote side, in the binding's comparable representation. */
  remoteHash: string;
  remoteRevision?: string;
}
export interface FileBaseline {
  bindingId: string;
  path: string;
  kind: FileKind;
  contentHash: string;
  logicalText?: string;
  localLineEnding?: LineEnding;
  remoteHash: string;
  remoteRevision?: string;
  verifiedAt: number;
}
export interface StoredBinding {
  binding: BindingRecord;
  rootHandle: LocalDirectoryHandle;
  /** Permission must be queried after reading this handle. This field proves no permission. */
  verification: { verifiedAt: number; scopeFingerprint: string };
}
export interface OperationIntent {
  id: string;
  bindingId: string;
  path: string;
  kind: 'text' | 'binary';
  ownerEpoch: string;
  localBeforeHash: string;
  remoteBeforeHash: string;
  targetBytes: Uint8Array;
  logicalText?: string;
  localLineEnding?: LineEnding;
}
export interface JournalOperation extends OperationRecord {
  contentHash: string;
  targetRemoteHash: string;
  logicalText?: string;
  localLineEnding?: LineEnding;
  remoteEvidence?: SaveEvidence;
  remoteConfirmedHash?: string;
  localWrittenHash?: string;
  backupIds: string[];
}
export interface BackupRecord {
  id: string;
  bindingId: string;
  path: string;
  operationId: string;
  source: 'local' | 'remote';
  contentHash: string;
  size: number;
  createdAt: number;
  pinned: boolean;
}
export interface RepositoryOptions {
  name?: string;
  backupLimitBytes?: number;
  completedVersionsPerFile?: number;
  now?: () => number;
  /** Advisory only; actual QuotaExceededError always stops the transaction. */
  estimateStorage?: () => Promise<{ usage?: number; quota?: number }>;
}
export interface SyncRepository {
  createVerifiedBinding(input: {
    binding: BindingRecord; rootHandle: LocalDirectoryHandle; baselines: BaselineInput[];
    verification: { verifiedAt: number; scopeFingerprint: string };
  }): Promise<Result<void>>;
  listBindings(): Promise<Result<StoredBinding[]>>;
  getBinding(id: string): Promise<Result<StoredBinding>>;
  readBaseline(bindingId: string, path: string): Promise<Result<{ baseline: FileBaseline; bytes: Uint8Array }>>;
  listBaselines(bindingId: string): Promise<Result<FileBaseline[]>>;
  beginOperation(intent: OperationIntent): Promise<Result<JournalOperation>>;
  saveBackup(operationId: string, ownerEpoch: string, snapshot: FileSnapshot, source?: 'local' | 'remote'): Promise<Result<{ backupId: string }>>;
  markRemoteSubmitted(operationId: string, ownerEpoch: string): Promise<Result<JournalOperation>>;
  recordRemoteConfirmation(operationId: string, ownerEpoch: string, evidence: SaveEvidence, remoteHash: string): Promise<Result<JournalOperation>>;
  recordLocalWritten(operationId: string, ownerEpoch: string, snapshot: FileSnapshot): Promise<Result<JournalOperation>>;
  verifyOperation(operationId: string, ownerEpoch: string, currentLocal: FileSnapshot, currentRemoteHash: string): Promise<Result<JournalOperation>>;
  commitOperation(operationId: string, ownerEpoch: string): Promise<Result<FileBaseline>>;
  stopOperation(operationId: string, ownerEpoch: string, phase: 'paused' | 'conflict' | 'unconfirmed' | 'failed'): Promise<Result<JournalOperation>>;
  listRecoverableOperations(bindingId?: string): Promise<Result<JournalOperation[]>>;
  listBackups(bindingId: string): Promise<Result<BackupRecord[]>>;
  exportBackup(backupId: string): Promise<Result<{ backup: BackupRecord; bytes: Uint8Array }>>;
  pruneCompletedBackups(bindingId: string): Promise<Result<number>>;
  close(): void;
}

/** Shared boundary types. Implementations live in their owned modules. */
export type ConnectionMode = 'strict' | 'root-name-flexible';
export type ContentPolicy = 'utf8-lf' | 'byte-exact';
export type LineEnding = 'lf' | 'crlf';
export type FileKind = 'text' | 'binary';

export interface SyncError {
  code: string;
  message: string;
  path?: string;
  retryable?: boolean;
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: SyncError };

export interface ProjectIdentity {
  origin: string;
  projectId: string;
  title: string;
}

export interface IgnoreConfig {
  useDefaults: boolean;
  rules: string[];
}

export interface FileEntry {
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  lastModified?: number;
  remoteEntityId?: string;
}

export interface FileSnapshot {
  path: string;
  bytes: Uint8Array;
  sha256: string;
  size: number;
  lastModified?: number;
}

export interface TextChange {
  from: number;
  to: number;
  insert: string;
  /** Expected text in the replaced range, used for compare-and-dispatch. */
  expectedDeleted?: string;
}

export interface ActiveTextSnapshot {
  projectId: string;
  documentId: string;
  path: string;
  text: string;
  editorEpoch: string;
  generation: number;
  identityVerified: boolean;
}

export interface ApplyTextRequest {
  operationId: string;
  projectId: string;
  documentId: string;
  editorEpoch: string;
  expectedGeneration: number;
  changes: TextChange[];
}

export type CapabilityState = 'supported' | 'unsupported' | 'unverified';
export interface Capability {
  state: CapabilityState;
  reason: string;
}
export interface OverleafCapabilities {
  readActiveText: Capability;
  applyActiveText: Capability;
  confirmSaved: Capability;
  listProjectFiles: Capability;
  readBinary: Capability;
  writeBinary: Capability;
}

export interface SaveEvidence {
  operationId: string;
  state: 'submitted' | 'confirmed' | 'unconfirmed';
  /** Only present when correlated server-side evidence has been verified. */
  revision?: string;
  description: string;
}

export type BinaryFallback = 'ask' | 'local' | 'remote';
export type OperationPhase =
  | 'planned'
  | 'backed-up'
  | 'remote-submitted'
  | 'remote-confirmed'
  | 'local-written'
  | 'verified'
  | 'committed'
  | 'paused'
  | 'conflict'
  | 'unconfirmed'
  | 'failed';

export interface OperationRecord {
  id: string;
  bindingId: string;
  path: string;
  kind: 'text' | 'binary' | 'structure';
  phase: OperationPhase;
  ownerEpoch: string;
  createdAt: number;
  updatedAt: number;
  localBeforeHash?: string;
  remoteBeforeHash?: string;
  targetHash?: string;
  error?: SyncError;
}

export interface BindingRecord {
  id: string;
  project: ProjectIdentity;
  localRootName: string;
  mode: ConnectionMode;
  contentPolicy: ContentPolicy;
  ignore: IgnoreConfig;
  binaryFallback: BinaryFallback;
  createdAt: number;
}

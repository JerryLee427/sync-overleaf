/** One regular file, identified relative to the connected remote project. */
export type AssetFile = { path: string; size?: number; version: string };
export type AssetListing = { files: AssetFile[]; folders: string[] };
export type AssetRemote = {
  list(): Promise<AssetListing>;
  read(path: string, version: string): Promise<Buffer>;
  write(path: string, data: Buffer, expected: string | null): Promise<void>;
};

/** A submitted write whose result cannot yet be established. */
export class UncertainWrite extends Error {}

export type AssetSession = {
  home: string;
  root: string;
  kind: 'git' | 'browser';
  site: string;
  projectId: string;
  remote: AssetRemote;
  current: () => Promise<void>;
  dirty: (absolutePath: string) => boolean;
  protectedPaths: () => Promise<{ local: string[]; remote: string[] }>;
  withWriteLock<T>(fn: () => Promise<T>, localTarget?: string): Promise<T>;
};

export type AssetDirection = 'upload' | 'download';
export type LocalFile = { id: string; absolute: string; path: string; size: number; selected: boolean };
export type LocalSelection = { mode: 'files' | 'folder'; files: LocalFile[]; warnings: string[] };
export type RemoteSelection = { mode: 'files' | 'folder'; paths: string[] };
export type TransferStatus = 'pending' | 'conflict' | 'protected' | 'success' | 'skipped' | 'failed' | 'uncertain';
export type TransferItem = {
  id: string; source: string; target: string; size?: number; selected: boolean;
  action: 'transfer' | 'skip' | 'replace'; status: TransferStatus; message?: string; receiptId?: string;
  conflict?: 'batch' | 'existing';
};
export type TransferPlan = { id: string; direction: AssetDirection; target: string; items: TransferItem[]; warnings: string[] };
export type TransferResult = { items: TransferItem[]; cancelled: boolean };

import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { lstat, open, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { allowedSite, objectId, uuid } from '../../../src/browser/protocol';
import { atomic, missing, safePath, sha } from '../local';
import { read, serialize, withLock } from '../store';
import type { AssetSession } from './types';

export type PendingIdentity = Pick<AssetSession, 'kind' | 'site' | 'projectId' | 'root'>;
export type TransferRecord = PendingIdentity & {
  id?: string;
  direction: 'upload' | 'download';
  /** Absolute local path and remote project-relative path. */
  local: string;
  remote: string;
  targetHash: string;
  beforeHash: string | null;
};
export type PendingRecord = Omit<TransferRecord, 'id'> & { id: string; time: number };
type Stored = PendingRecord & { pending: boolean; backup: boolean; backupSize: number };
export type AssetBackupEntry = PendingRecord & {
  size: number;
  hash: string;
  revision: string;
  protectedReason?: string;
};
const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const bad = () => Error('文件传输记录损坏或发生变化，请先检查备份。');
function absolute(s: unknown): s is string {
  return typeof s === 'string' && !!s && !s.includes('\0') && isAbsolute(s) && normalize(s) === s;
}
function valid(r: Stored) {
  try {
    return !!r && uuid(r.id) && Number.isSafeInteger(r.time) && r.time > 0 &&
      ['git', 'browser'].includes(r.kind) && allowedSite(r.site) && objectId(r.projectId) && absolute(r.root) &&
      ['upload', 'download'].includes(r.direction) && absolute(r.local) && safePath(r.remote) === r.remote &&
      digest(r.targetHash) && (r.beforeHash === null || digest(r.beforeHash)) &&
      typeof r.pending === 'boolean' && typeof r.backup === 'boolean' &&
      Number.isSafeInteger(r.backupSize) && r.backupSize >= 0 && (!r.backup || !!r.beforeHash);
  } catch { return false; }
}
function matches(a: PendingIdentity, b: PendingIdentity) {
  return a.kind === b.kind && a.site === b.site && a.projectId === b.projectId && a.root === b.root;
}
async function targetKey(r: TransferRecord) {
  const fold = (x: string) => x.normalize('NFC').toLowerCase();
  if (r.direction === 'upload') return JSON.stringify(['remote', r.site, r.projectId, fold(r.remote)]);
  const parent = await realpath(dirname(r.local)).catch(() => dirname(r.local));
  return JSON.stringify(['local', fold(join(parent, basename(r.local)))]);
}

/** Durable write receipts and optional raw-byte backups. Never store attempted new contents. */
export class AssetHistory {
  readonly dir: string;
  constructor(home: string) { this.dir = join(home, 'asset-history'); }
  private path(id: string, suffix: 'json' | 'bin') {
    if (!uuid(id)) throw bad();
    return join(this.dir, id + '.' + suffix);
  }
  private async load(id: string): Promise<Stored> {
    const file = this.path(id, 'json'), stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768) throw bad();
    const r = await read<Stored>(file);
    if (!valid(r) || r.id !== id) throw bad();
    return r;
  }
  private async records() {
    let files: string[];
    try { files = await readdir(this.dir); } catch (e) { if (missing(e)) return []; throw e; }
    const out: Stored[] = [];
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      if (!uuid(name.slice(0, -5))) throw bad();
      out.push(await this.load(name.slice(0, -5)));
    }
    return out;
  }
  async prepare(record: TransferRecord, backupBytes?: Buffer): Promise<string> {
    const id = record.id ?? randomUUID();
    const r: Stored = { ...record, id, time: Date.now(), pending: true, backup: backupBytes !== undefined, backupSize: backupBytes?.length ?? 0 };
    if (!valid(r) || (backupBytes && (!Buffer.isBuffer(backupBytes) || sha(backupBytes) !== r.beforeHash))) throw bad();
    return withLock(this.dir, async () => {
      try { await lstat(this.path(id, 'json')); throw Error('传输记录已存在。'); }
      catch (e) { if (!missing(e)) throw e; }
      const key = await targetKey(r);
      for (const other of await this.records())
        if (other.pending && await targetKey(other) === key) throw Error('该文件仍有结果未知的传输，请先核验。');
      let created = false;
      try {
        if (backupBytes !== undefined) {
          const file = await open(this.path(id, 'bin'), 'wx', 0o600);
          created = true;
          try { await file.writeFile(backupBytes); await file.sync(); } finally { await file.close(); }
        }
        await atomic(this.path(id, 'json'), serialize(r));
      } catch (e) {
        if (created) await unlink(this.path(id, 'bin')).catch(() => {});
        throw e;
      }
      return id;
    });
  }
  async settle(id: string, status: 'complete' | 'failed'): Promise<void> {
    if (status !== 'complete' && status !== 'failed') throw bad();
    await withLock(this.dir, async () => {
      const r = await this.load(id);
      if (!r.pending) return;
      if (r.backup) await atomic(this.path(id, 'json'), serialize({ ...r, pending: false }));
      else await unlink(this.path(id, 'json'));
    });
  }
  async resolve(id: string): Promise<void> { await this.settle(id, 'complete'); }
  async listUncertain(identity: PendingIdentity): Promise<PendingRecord[]> {
    return (await this.records()).filter(r => r.pending && matches(r, identity));
  }
  async listAllUncertain(): Promise<PendingRecord[]> {
    return (await this.records()).filter(r => r.pending);
  }
  async listBackups(): Promise<AssetBackupEntry[]> {
    const entries: AssetBackupEntry[] = [];
    const records = await this.records();
    const pendingKeys = new Set(await Promise.all(records.filter(r => r.pending).map(targetKey)));
    for (const r of records) {
      if (!r.backup || !r.beforeHash) continue;
      let damaged = false;
      try {
        const stat = await lstat(this.path(r.id, 'bin'));
        damaged = !stat.isFile() || stat.isSymbolicLink() || stat.size !== r.backupSize;
      } catch { damaged = true; }
      entries.push({ ...r, size: r.backupSize, hash: r.beforeHash,
        revision: sha(JSON.stringify(r)), ...(damaged ? { protectedReason: '备份文件不存在或大小不符' } :
          pendingKeys.has(await targetKey(r)) ? { protectedReason: '文件存在待核验的传输' } : {}) });
    }
    return entries.sort((a, b) => b.time - a.time);
  }
  async getBackup(id: string): Promise<{ entry: AssetBackupEntry; bytes: Buffer }> {
    const entry = (await this.listBackups()).find(x => x.id === id);
    if (!entry || entry.protectedReason === '备份文件不存在或大小不符') throw bad();
    const bytes = await readFile(this.path(id, 'bin'));
    if (bytes.length !== entry.size || sha(bytes) !== entry.hash) throw bad();
    return { entry, bytes };
  }
  async deleteBackup(id: string, revision: string): Promise<void> {
    await withLock(this.dir, async () => {
      const r = await this.load(id);
      if (!r.backup || r.pending || sha(JSON.stringify(r)) !== revision) throw bad();
      const key = await targetKey(r);
      for (const other of await this.records())
        if (other.pending && await targetKey(other) === key) throw Error('文件存在待核验的传输，暂不能删除备份。');
      const file = this.path(id, 'bin'), stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== r.backupSize || sha(await readFile(file)) !== r.beforeHash) throw bad();
      await unlink(this.path(id, 'json'));
      await unlink(file);
    });
  }
}

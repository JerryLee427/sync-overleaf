import { join, isAbsolute, normalize } from 'node:path';
import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { CLOUD, objectId, uuid } from '../../src/browser/protocol';
import { atomic, missing, safePath, sha } from './local';
import { browserDir, read, serialize, withLock } from './store';
import type { Backup } from './browser/sync';

export type BackupFile = { local: string; remote: string; beforeLocal: string; beforeRemote: string; target: string; pairId?: string; documentId?: string };
export type BackupEntry = {
  key: string; kind: 'git' | 'browser'; project: string; root: string; site: string;
  time: number; size: number; files: BackupFile[]; pinned: boolean; protectedReason?: string;
  operation: string; revision: string; archivedUnknown?: boolean;
};
export type BackupSummary = Omit<BackupEntry, 'files'> & {
  files: Pick<BackupFile, 'local' | 'remote' | 'pairId' | 'documentId'>[];
};
type GitState = { roots: string[]; uncertain: boolean; pending?: string; archived: Map<string, string> };
type BrowserState = { id: string; bad: boolean; archived: Map<string, string> };
type ScanCache = { git: Map<string, Promise<GitState>>; browser: Map<string, Promise<BrowserState>> };
function scanCache(): ScanCache { return { git: new Map(), browser: new Map() }; }
function summary(entry: BackupEntry): BackupSummary {
  return { ...entry, files: entry.files.map(({ local, remote, pairId, documentId }) => ({
    local, remote, ...(pairId ? { pairId } : {}), ...(documentId ? { documentId } : {}),
  })) };
}
export type CleanupPlan = {
  items: { key: string; revision: string; size: number; archivedUnknown?: boolean }[];
  blocked: { key: string; reason: string }[];
  count: number; bytes: number;
};
export type CleanupSettings = { enabled: boolean; days: number; keep: number };
type Meta = { pins: string[]; settings: CleanupSettings };
const defaults: CleanupSettings = { enabled: false, days: 90, keep: 30 };
const bad = () => Error('备份信息已变化或不可读取，请重新查看。');
const fileName = /^(\d+)-([a-f0-9-]{36})\.json$/;
const workspaceName = /^[a-f0-9]{64}$/;
const gitName = /^[a-f0-9]{24}$/;
const siteName = /^site-[a-f0-9]{64}$/;
function rootValid(root: unknown): root is string {
  return typeof root === 'string' && isAbsolute(root) && normalize(root) === root && !root.includes('\0');
}
function originValid(origin: unknown): origin is string {
  if (typeof origin !== 'string') return false;
  try { const u = new URL(origin); return u.protocol === 'https:' && u.origin === origin && !u.username && !u.password; }
  catch { return false; }
}
function pathValid(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  try { return safePath(path) === path; } catch { return false; }
}
function keyParts(key: string) {
  const p = key.split('/');
  if (p[0] === 'git' && p.length === 3 && gitName.test(p[1]!) && fileName.test(p[2]!)) return p;
  if (p[0] === 'browser' && (p.length === 3 || p.length === 4) && workspaceName.test(p[1]!) &&
      (p.length === 3 || siteName.test(p[2]!)) && fileName.test(p.at(-1)!)) return p;
  throw bad();
}
async function dirs(path: string) {
  try { return (await readdir(path, { withFileTypes: true })).filter(x => x.isDirectory() && !x.isSymbolicLink()).map(x => x.name); }
  catch (e) { if (missing(e)) return []; throw e; }
}
async function names(path: string) {
  try { return (await readdir(path, { withFileTypes: true })).filter(x => x.isFile() && !x.isSymbolicLink() && fileName.test(x.name)).map(x => x.name); }
  catch (e) { if (missing(e)) return []; throw e; }
}
async function regular(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw bad();
  return info;
}
async function checkedDirs(parts: string[], root: string) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw bad();
  }
}
function validSettings(s: CleanupSettings) {
  return !!s && typeof s.enabled === 'boolean' && Number.isSafeInteger(s.days) && s.days >= 1 && s.days <= 36500 &&
    Number.isSafeInteger(s.keep) && s.keep >= 1 && s.keep <= 10000;
}

/** Local history only. File paths are validated and never refer to the user's project files. */
export class BackupManager {
  private readonly manager: string;
  private readonly metadata: string;
  constructor(private readonly home: string) {
    this.manager = join(home, 'backup-management');
    this.metadata = join(this.manager, 'settings.json');
  }
  private async meta(): Promise<Meta> {
    try {
      await regular(this.metadata);
      const x = await read<Meta>(this.metadata);
      if (!x || !Array.isArray(x.pins) || x.pins.some(k => typeof k !== 'string') || !validSettings(x.settings)) throw bad();
      x.pins.forEach(keyParts);
      return x;
    } catch (e) { if (missing(e)) return { pins: [], settings: { ...defaults } }; throw e; }
  }
  private async saveMeta(meta: Meta) {
    await mkdir(this.manager, { recursive: true, mode: 0o700 });
    await atomic(this.metadata, serialize(meta));
  }
  private path(key: string) {
    const p = keyParts(key);
    return p[0] === 'git' ? join(this.home, p[1]!, 'history', p[2]!) : join(this.home, ...p);
  }
  private lockDir(key: string) {
    const p = keyParts(key);
    return p[0] === 'git' ? join(this.home, p[1]!) : join(this.home, 'browser', p[1]!);
  }
  private async gitRoots(id: string): Promise<GitState> {
    const dir = join(this.home, id), roots = new Set<string>();
    const archived = new Map<string, string>();
    let uncertain = false, pending: string | undefined;
    const readBinding = async (path: string, live: boolean) => {
      try {
        await regular(path);
        const b = await read<{ root?: unknown; project?: unknown; pairs?: unknown; pending?: any }>(path);
        if (!rootValid(b.root) || b.project !== id) throw bad();
        roots.add(b.root);
        if (b.pending !== undefined) {
          const p = b.pending;
          if (!p || typeof p !== 'object') throw bad();
          if (!uuid(p.id) || !Number.isSafeInteger(p.time) || p.time <= 0 ||
              !Array.isArray(p.steps) || !p.steps.length || !Array.isArray(b.pairs) ||
              p.steps.some((step: any) => !step || !uuid(step.id) || !pathValid(step.local) || !pathValid(step.cloud) ||
                ['beforeLocal', 'beforeRemote', 'target'].some(k => typeof step[k] !== 'string') ||
                !(b.pairs as any[]).some(pair => pair && pair.id === step.id && pair.local === step.local && pair.cloud === step.cloud))) throw bad();
          if (live) pending = p.id;
          else archived.set(p.id, sha(JSON.stringify(p)));
        }
      } catch (e) { if (!missing(e)) uncertain = true; }
    };
    await readBinding(join(dir, 'binding.json'), true);
    for (const name of await names(join(dir, 'released-bindings'))) await readBinding(join(dir, 'released-bindings', name), false);
    return { roots: [...roots], uncertain, pending, archived };
  }
  private async browserPending(workspace: string): Promise<BrowserState> {
    const base = join(this.home, 'browser', workspace), archived = new Map<string, string>();
    let id = '', badRecord = false;
    const inspect = async (path: string, live: boolean) => {
      try {
      await regular(path);
      const pending = await read<any>(path);
      if (!pending || !uuid(pending.id) || !Number.isSafeInteger(pending.time) || pending.time <= 0 ||
          !rootValid(pending.root) || browserDir(this.home, pending.root) !== join(this.home, 'browser', workspace) ||
          !originValid(pending.site) || !pathValid(pending.local) || !pending.page ||
          !objectId(pending.page.projectId) || !objectId(pending.page.documentId) || !pathValid(pending.page.path) ||
          typeof pending.raw !== 'string' || typeof pending.page.text !== 'string' || typeof pending.target !== 'string' ||
          !['pull', 'push', 'merge'].includes(pending.direction)) throw bad();
      if (live) id = pending.id;
      else archived.set(pending.id, sha(JSON.stringify(pending)));
      } catch (e) { if (!missing(e)) badRecord = true; }
    };
    await inspect(join(base, 'pending.json'), true);
    for (const name of await names(join(base, 'released-bindings')))
      await inspect(join(base, 'released-bindings', name), false);
    return { id, bad: badRecord, archived };
  }
  private async readOne(key: string, pins: Set<string>, cache = scanCache()): Promise<BackupEntry> {
    const parts = keyParts(key), filename = parts.at(-1)!, parsed = fileName.exec(filename)!;
    const kind = parts[0] as 'git' | 'browser', file = this.path(key);
    let size = 0, revision = '';
    const base: BackupEntry = { key, kind, project: kind === 'git' ? parts[1]! : '', root: '', site: kind === 'git' ? CLOUD : '', time: Number(parsed[1]), size, files: [], pinned: pins.has(key), operation: '未知', revision };
    try {
      await checkedDirs(kind === 'git' ? [parts[1]!, 'history'] : parts.slice(0, -1), this.home);
      const info = await regular(file); size = info.size;
      const bytes = await readFile(file); revision = sha(bytes);
      const wrapper = JSON.parse(bytes.toString('utf8'));
      if (wrapper?.version !== 1 || typeof wrapper.data !== 'string' || wrapper.hash !== sha(wrapper.data)) throw bad();
      const x = JSON.parse(wrapper.data);
      if (!x || x.id !== parsed[2] || x.time !== Number(parsed[1]) || !uuid(x.id) || !Number.isSafeInteger(x.time) || x.time <= 0) throw bad();
      if (kind === 'git') {
        if (!Array.isArray(x.steps) || !x.steps.length || x.steps.length > 10000) throw bad();
        const files: BackupFile[] = x.steps.map((step: any) => {
          if (!step || !uuid(step.id) || !pathValid(step.local) || !pathValid(step.cloud) ||
              ['beforeLocal', 'beforeRemote', 'target'].some(k => typeof step[k] !== 'string')) throw bad();
          return { local: step.local, remote: step.cloud, pairId: step.id, beforeLocal: step.beforeLocal, beforeRemote: step.beforeRemote, target: step.target };
        });
        let state = cache.git.get(parts[1]!);
        if (!state) { state = this.gitRoots(parts[1]!); cache.git.set(parts[1]!, state); }
        const binding = await state;
        if (x.root !== undefined && !rootValid(x.root)) throw bad();
        const root = rootValid(x.root) ? x.root : binding.roots.length === 1 ? binding.roots[0]! : '';
        const protectedReason = binding.uncertain ? '绑定记录损坏，暂不能安全清理' : binding.pending === x.id ? '同步结果待核验' : !root ? '旧备份未记录原目录，来源不确定' : undefined;
        const operations = new Set(files.map(file => {
          const local = file.beforeLocal.replace(/\r\n/g, '\n');
          const remote = file.beforeRemote.replace(/\r\n/g, '\n');
          if (file.target === local && file.target !== remote) return '推送网页';
          if (file.target === remote && file.target !== local) return '接收网页';
          return '人工合并';
        }));
        const archivedUnknown = binding.archived.get(x.id) === sha(JSON.stringify(x));
        const operation = (!x.manual ? '自动同步' : operations.size === 1 ? [...operations][0]! : '批量同步') +
          (archivedUnknown ? ' · 已归档，结果未知' : '');
        return { ...base, size, revision, root, files, operation,
          ...(archivedUnknown ? { archivedUnknown } : {}), ...(protectedReason ? { protectedReason } : {}) };
      }
      if (!rootValid(x.root) || browserDir(this.home, x.root) !== join(this.home, 'browser', parts[1]!) ||
          !originValid(x.site) || (parts.length === 4 && parts[2] !== 'site-' + sha(x.site)) ||
          !pathValid(x.local) || !x.page || !objectId(x.page.projectId) || !objectId(x.page.documentId) || !pathValid(x.page.path) ||
          typeof x.raw !== 'string' || typeof x.page.text !== 'string' || typeof x.target !== 'string' ||
          !['pull', 'push', 'merge'].includes(x.direction)) throw bad();
      let state = cache.browser.get(parts[1]!);
      if (!state) { state = this.browserPending(parts[1]!); cache.browser.set(parts[1]!, state); }
      const pending = await state;
      const protectedReason = pending.bad ? '待核验记录损坏，暂不能安全清理' : pending.id === x.id ? '同步结果待核验' : undefined;
      const archivedUnknown = pending.archived.get(x.id) === sha(JSON.stringify(x));
      return { ...base, size, revision, root: x.root, site: x.site, project: x.page.projectId,
        files: [{ local: x.local, remote: x.page.path, documentId: x.page.documentId, beforeLocal: x.raw, beforeRemote: x.page.text, target: x.target }],
        operation: (x.direction === 'push' ? '推送网页' : x.direction === 'pull' ? '接收网页' : '人工合并') +
          (archivedUnknown ? ' · 已归档，结果未知' : ''),
        ...(archivedUnknown ? { archivedUnknown } : {}),
        ...(protectedReason ? { protectedReason } : {}) };
    } catch {
      return { ...base, size, revision, protectedReason: '备份损坏、来源不明或不可读取' };
    }
  }
  private async all(pins: Set<string>) {
    const keys: string[] = [];
    for (const id of await dirs(this.home)) {
      if (!gitName.test(id)) continue;
      for (const file of await names(join(this.home, id, 'history'))) keys.push(['git', id, file].join('/'));
    }
    const browser = join(this.home, 'browser');
    for (const workspace of await dirs(browser)) {
      if (!workspaceName.test(workspace)) continue;
      const dir = join(browser, workspace);
      for (const file of await names(dir)) keys.push(['browser', workspace, file].join('/'));
      for (const site of await dirs(dir)) {
        if (!siteName.test(site)) continue;
        for (const file of await names(join(dir, site))) keys.push(['browser', workspace, site, file].join('/'));
      }
    }
    const out: BackupSummary[] = [], cache = scanCache();
    for (const key of keys) out.push(summary(await this.readOne(key, pins, cache)));
    return out.sort((a, b) => b.time - a.time || a.key.localeCompare(b.key));
  }
  async list() { return this.all(new Set((await this.meta()).pins)); }
  async get(key: string) {
    keyParts(key);
    const result = await this.readOne(key, new Set((await this.meta()).pins));
    if (!result.revision) throw bad();
    return result;
  }
  async getBrowserBackup(key: string): Promise<Backup> {
    const entry = await this.get(key);
    if (entry.kind !== 'browser' || entry.protectedReason === '备份损坏、来源不明或不可读取') throw bad();
    const bytes = await readFile(this.path(key));
    if (sha(bytes) !== entry.revision) throw bad();
    const wrapped = JSON.parse(bytes.toString('utf8'));
    return JSON.parse(wrapped.data) as Backup;
  }
  async setPinned(key: string, pinned: boolean) {
    if (typeof pinned !== 'boolean') throw bad();
    return withLock(this.manager, async () => {
      const meta = await this.meta(), entry = await this.readOne(key, new Set(meta.pins));
      if (!entry.revision) throw bad();
      const pins = new Set(meta.pins); pinned ? pins.add(key) : pins.delete(key);
      meta.pins = [...pins].sort(); await this.saveMeta(meta);
    });
  }
  async getSettings() { return { ...(await this.meta()).settings }; }
  async setSettings(settings: CleanupSettings) {
    if (!validSettings(settings)) throw Error('备份保留天数或数量无效。');
    return withLock(this.manager, async () => { const meta = await this.meta(); meta.settings = { ...settings }; await this.saveMeta(meta); });
  }
  async plan(keys: string[]): Promise<CleanupPlan> {
    if (!Array.isArray(keys) || keys.some(k => typeof k !== 'string')) throw bad();
    const all = new Map((await this.list()).map(x => [x.key, x]));
    const items: CleanupPlan['items'] = [], blocked: CleanupPlan['blocked'] = [];
    for (const key of [...new Set(keys)]) {
      keyParts(key);
      const x = all.get(key);
      if (!x) { blocked.push({ key, reason: '备份不存在' }); continue; }
      const reason = x.pinned ? '已标记保留' : x.protectedReason;
      if (reason) blocked.push({ key, reason });
      else items.push({ key, revision: x.revision, size: x.size,
        ...(x.archivedUnknown ? { archivedUnknown: true } : {}) });
    }
    return { items, blocked, count: items.length, bytes: items.reduce((sum, x) => sum + x.size, 0) };
  }
  private validatePlan(plan: CleanupPlan) {
    if (!plan || !Array.isArray(plan.items) || plan.items.some(x => !x || typeof x.key !== 'string' || !/^[a-f0-9]{64}$/.test(x.revision))) throw bad();
    if (new Set(plan.items.map(x => x.key)).size !== plan.items.length) throw bad();
  }
  private async removeLocked(plan: CleanupPlan, pins: Set<string>): Promise<{count:number; bytes:number}> {
    this.validatePlan(plan);
    // Each writer and this manager take the same lock for the backing history directory.
    const grouped = new Map<string, typeof plan.items>();
    for (const item of plan.items) {
      const dir = this.lockDir(item.key), group = grouped.get(dir) ?? [];
      group.push(item); grouped.set(dir, group);
    }
    const groups = [...grouped].sort(([a], [b]) => {
      const left = a.startsWith(join(this.home, 'browser') + '/') ? 0 : 1;
      const right = b.startsWith(join(this.home, 'browser') + '/') ? 0 : 1;
      return left - right || a.localeCompare(b);
    });
    const lock = async (index: number): Promise<{count:number; bytes:number}> => {
      if (index < groups.length) return withLock(groups[index]![0], () => lock(index + 1));
      const validated: BackupSummary[] = [], cache = scanCache();
      for (const [, items] of groups) for (const item of items) {
        const entry = summary(await this.readOne(item.key, pins, cache));
        if (entry.revision !== item.revision || entry.size !== item.size || entry.pinned || entry.protectedReason ||
            !!entry.archivedUnknown !== !!item.archivedUnknown) throw bad();
        validated.push(entry);
      }
      let count = 0, bytes = 0;
      for (const entry of validated) { await unlink(this.path(entry.key)); count++; bytes += entry.size; }
      return { count, bytes };
    };
    return lock(0);
  }
  async remove(plan: CleanupPlan): Promise<{count:number; bytes:number}> {
    this.validatePlan(plan);
    return withLock(this.manager, async () => this.removeLocked(plan, new Set((await this.meta()).pins)));
  }
  async cleanupAuto(): Promise<{count:number; bytes:number}> {
    return withLock(this.manager, async () => {
      const meta = await this.meta(), settings = meta.settings;
      if (!settings.enabled) return { count: 0, bytes: 0 };
      const all = await this.all(new Set(meta.pins)), keep = new Set<string>(), counts = new Map<string, number>();
      // Entries are newest first. A multi-file job is retained if any constituent file needs it.
      for (const entry of all) for (const file of entry.files) {
        const group = JSON.stringify([entry.kind, entry.site, entry.project, entry.root, file.local, file.remote]);
        const n = counts.get(group) ?? 0; counts.set(group, n + 1);
        if (n < settings.keep) keep.add(entry.key);
      }
      const old = Date.now() - settings.days * 24 * 60 * 60 * 1000;
      const eligible = all.filter(x => x.time < old && !keep.has(x.key) && !x.pinned && !x.protectedReason && !x.archivedUnknown);
      const items = eligible.map(({key, revision, size}) => ({key, revision, size}));
      return this.removeLocked({items, blocked: [], count:items.length, bytes:items.reduce((n, x) => n + x.size, 0)}, new Set(meta.pins));
    });
  }
}

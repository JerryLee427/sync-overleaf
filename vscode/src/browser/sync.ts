import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { buildTextChanges } from '../../../src/core/changes';
import { MAX_TEXT_LENGTH } from '../../../src/adapters/overleaf/protocol';
import { SITE, allowedSite, samePage, type Snapshot } from '../../../src/browser/protocol';
import { siteLabel } from '../../../src/browser/site-label';
import { validateTextChanges } from '../../../src/page-bridge/controller';
import { atomic, encode, missing, readLocal, replace, sha, tex } from '../local';
import { browserDir, read, serialize, Store, withLock } from '../store';
import type { Link } from './transport';
import type { BindingGuard } from './transfer';
import { browserResetId, projectGuardDir } from '../bindings';

export type Direction = 'pull' | 'push';
export interface Backup {
  id: string;
  time: number;
  site: string;
  root: string;
  local: string;
  raw: string;
  page: Snapshot;
  direction: Direction | 'merge';
  target: string;
}
type Record = { key: string; hash: string; time: number };
type CheckIntent = 'verify' | 'inspect';
export type Editor = () => { version: number; dirty: boolean; text: string } | undefined;
export type Preview = Awaited<ReturnType<BrowserSync['check']>>;
const stale = () => Error('检查后文件、编辑器或连接状态发生变化，请重新检查差异。');
const keyOf = (site: string, local: string, remote: Pick<Snapshot, 'projectId' | 'path' | 'documentId'>) =>
  sha(JSON.stringify([site, remote.projectId, remote.documentId, remote.path, local]));
const revisionKey = (key: string, resetId: string) => resetId ? sha(JSON.stringify([key, resetId])) : key;
const pendingBlock = (pending: Backup, site: string, projectId: string) =>
  pending.site === site && pending.page.projectId === projectId
    ? '请先核对 ' + pending.local + ' 的待核验操作'
    : '请先返回 ' + siteLabel(pending.site) + ' 核对 ' + pending.local + ' ↔ ' + pending.page.projectId + '/' + pending.page.path;
export function pendingDetails(p: Preview) {
  const job = p.hold;
  if (!job) return p.state;
  if (job.page.projectId !== p.page.projectId || job.page.path !== p.page.path ||
      job.page.documentId !== p.page.documentId) return p.blocked || p.state;
  const writes = [job.raw.replace(/\r\n/g, '\n') !== job.target ? '本地' : '',
    job.page.text !== job.target ? '网页' : ''].filter(Boolean).join('和') || '无';
  return '待核验 · ' + new Date(job.time).toLocaleString() + ' · ' +
    ({ push: '本地 → 网页', pull: '网页 → 本地', merge: '逐行合并' } as const)[job.direction] +
    ' · 计划写入' + writes + ' · 当前本地' + (p.local.text === job.target ? '符合' : '不符合') +
    '目标 · 当前网页' + (p.page.text === job.target ? '符合' : '不符合') + '目标';
}
async function optional<T>(file: string) {
  try {
    return await read<T>(file);
  } catch (e) {
    if (!missing(e)) throw e;
  }
}
export function restriction(p: Snapshot) {
  return (
    (!p.pullOnly && p.blocked) ||
    (p.server === 'different'
      ? '网页与服务器不一致，请等待保存或检查并发修改'
      : p.server === 'unavailable'
        ? '未取得服务器独立副本'
        : '')
  );
}
export class BrowserSync {
  private readonly baseDir: string;
  private identity?: string;
  private boundSite?: string;
  constructor(
    private home: string,
    readonly root: string,
    readonly local: string,
    private link: Pick<Link, 'request' | 'connected'> & Partial<Pick<Link, 'site'>>,
    private editor: Editor,
    private bindings?: Pick<BindingGuard, 'verify'> & Partial<Pick<BindingGuard, 'authorized' | 'assertTarget'>>,
  ) {
    this.baseDir = browserDir(home, root);
    tex(local);
  }
  private get site() {
    const site = this.link.site ?? SITE;
    if (!allowedSite(site)) throw stale();
    this.boundSite ??= site;
    if (this.boundSite !== site) throw stale();
    return site;
  }
  get dir() {
    const site = this.site;
    return site === SITE ? this.baseDir : join(this.baseDir, 'site-' + sha(site));
  }
  get pending() {
    return join(this.baseDir, 'pending.json');
  }
  private async remote() {
    const out = await this.link.request({ kind: 'read' });
    if (out.kind !== 'page') throw stale();
    const p = out.snapshot;
    const identity = keyOf(this.site, this.local, p) + p.editorEpoch;
    this.identity ??= identity;
    if (identity !== this.identity) throw Error('项目或文档已切换，请重新配对。');
    return p;
  }
  private unchanged(version: number | undefined, text: string) {
    const editor = this.editor();
    return (
      this.link.connected &&
      !editor?.dirty &&
      editor?.version === version &&
      (!editor || editor.text === text)
    );
  }
  private async guard(prev: Preview) {
    const now = await readLocal(this.root, this.local);
    if (await browserResetId(this.home, this.root, this.site, prev.page.projectId) !== prev.resetId ||
        now.rawText !== prev.local.rawText || !this.unchanged(prev.version, now.text)) throw stale();
  }
  private async verify(page: Pick<Snapshot, 'projectId' | 'path' | 'documentId' | 'text'>) {
    const key = revisionKey(keyOf(this.site, this.local, page),
      await browserResetId(this.home, this.root, this.site, page.projectId));
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await atomic(
      join(this.dir, key + '.verified'),
      serialize({ key, hash: sha(page.text), time: Date.now() }),
    );
  }
  // A download is enough to classify changes. Only check() on the opened
  // editor can grant a write, clear an uncertain receipt or archive it.
  async scan(page: Pick<Snapshot, 'projectId' | 'path' | 'documentId' | 'text'>, issue: string, intent: CheckIntent = 'verify') {
    return withLock(this.baseDir, async () => {
      if (this.bindings?.authorized) await this.bindings.verify(this.site, page.projectId, this.local, page);
      const local = await readLocal(this.root, this.local);
      if (local.text.length > MAX_TEXT_LENGTH) throw Error('正文过长');
      const version = this.editor()?.version;
      const key = keyOf(this.site, this.local, page);
      const resetId = await browserResetId(this.home, this.root, this.site, page.projectId);
      const last = await optional<Record>(join(this.dir, revisionKey(key, resetId) + '.verified'));
      const pending = await optional<Backup>(this.pending);
      const hold =
        !!pending &&
        pending.site === this.site &&
        pending.root === this.root &&
        keyOf(this.site, pending.local, pending.page) === key;
      const problem = !this.unchanged(version, local.text) ? '本地有未保存的修改或编辑器与磁盘不符' : issue;
      const blocked =
        problem ||
        (pending
          ? hold
            ? '上次写入待核验，点击复查'
            : pendingBlock(pending, this.site, page.projectId)
          : '');
      const equal = local.text === page.text;
      const remoteHash = sha(page.text);
      if (intent === 'verify' && equal && !blocked) await this.verify(page);
      const direction: Direction | undefined =
        blocked || equal
          ? undefined
          : last?.hash === remoteHash
            ? 'push'
            : last?.hash === sha(local.text)
              ? 'pull'
              : undefined;
      const status =
        blocked ||
        (equal
          ? '已一致'
          : direction === 'push'
            ? '本地已改 · 待推送'
            : direction === 'pull'
              ? '网页已改 · 待接收'
              : last
                ? '冲突 · 双方都已修改'
                : '首次不同 · 请审阅');
      return {
        text: local.text,
        plan: {
          base: last?.hash,
          version,
          resetId,
          localHash: sha(local.rawText),
          remoteHash,
          blocked,
          hold,
          direction,
          equal,
          status,
        },
      };
    });
  }
  async check(intent: CheckIntent = 'verify') {
    return withLock(this.baseDir, async () => {
      const page = await this.remote();
      this.bindings?.assertTarget?.(this.site, page.projectId);
      if (this.bindings?.authorized) await this.bindings.verify(this.site, page.projectId, this.local, page);
      const local = await readLocal(this.root, this.local);
      if (local.text.length > MAX_TEXT_LENGTH) throw Error('本地正文超过 262144 个 UTF-16 码元。');
      const version = this.editor()?.version;
      const key = keyOf(this.site, this.local, page);
      const resetId = await browserResetId(this.home, this.root, this.site, page.projectId);
      const last = await optional<Record>(join(this.dir, revisionKey(key, resetId) + '.verified'));
      const pending = await optional<Backup>(this.pending);
      const equal = page.text === local.text;
      const problem = !this.unchanged(version, local.text)
        ? '本地有未保存的修改或编辑器与磁盘不符'
        : restriction(page);
      const samePair =
        pending &&
        pending.site === this.site &&
        pending.root === this.root &&
        keyOf(this.site, pending.local, pending.page) === key;
      let hold = pending;
      if (intent === 'verify' && !problem && equal && (!pending || (samePair && pending.target === page.text))) {
        await this.verify(page);
        if (pending) {
          await unlink(this.pending);
          hold = undefined;
        }
      }
      const state = hold
        ? '上次写入待核验'
        : problem
          ? '仅预览'
          : equal
            ? '内容已核对'
            : !last
              ? '首次待对齐'
              : last.hash !== sha(local.text) && last.hash !== sha(page.text)
                ? '冲突 · 双方都已修改'
                : '有差异';
      const blocked = hold
        ? samePair
          ? '请核对备份和两端正文，未自动重发'
          : pendingBlock(hold, this.site, page.projectId)
        : problem;
      return {
        page,
        base: last?.hash,
        local,
        version,
        resetId,
        state,
        blocked,
        equal,
        hold,
        canArchive: !!(hold && samePair && !problem),
      };
    });
  }
  async archive(prev: Preview) {
    await withLock(this.baseDir, async () => {
      if (!this.bindings) throw stale();
      await this.bindings.verify(this.site, prev.page.projectId, this.local, prev.page);
      const pending = await read<Backup>(this.pending);
      if (!prev.canArchive || !prev.hold || pending.id !== prev.hold.id ||
          pending.site !== this.site || pending.root !== this.root ||
          keyOf(this.site, pending.local, pending.page) !== keyOf(this.site, this.local, prev.page))
        throw stale();
      await this.recheck(prev);
      await unlink(this.pending);
    });
  }
  private async recheck(prev: Preview) {
    const fresh = await this.remote();
    if (restriction(fresh) || !samePage(fresh, prev.page)) throw stale();
    await this.guard(prev);
  }
  async apply(prev: Preview, direction: Direction, progress: (s: string) => void) {
    const project = projectGuardDir(this.home, this.site, prev.page.projectId);
    const remote = join(
      this.home,
      'browser-remote',
      sha(JSON.stringify([this.site, prev.page.projectId, prev.page.documentId])),
    );
    return withLock(project, () => withLock(remote, () => this.writeLocked(prev, direction, progress)));
  }
  async applyMerged(prev: Preview, target: string, progress: (s: string) => void) {
    const project = projectGuardDir(this.home, this.site, prev.page.projectId);
    const remote = join(this.home, 'browser-remote', sha(JSON.stringify([this.site, prev.page.projectId, prev.page.documentId])));
    return withLock(project, () => withLock(remote, () => this.writeLocked(prev, 'merge', progress, target)));
  }
  private async writeLocked(prev: Preview, direction: Direction | 'merge', progress: (s: string) => void, merged?: string) {
    return withLock(this.baseDir, async () => {
      if (!this.bindings) throw stale();
      await this.bindings.verify(this.site, prev.page.projectId, this.local, prev.page);
      if (
        ((direction === 'push' || (direction === 'merge' && merged !== prev.page.text)) && prev.page.blocked) ||
        prev.blocked ||
        (prev.equal && direction !== 'merge') ||
        (await optional(this.pending))
      )
        throw stale();
      // Check even bindings from another window using this storage home.
      for (const id of await readdir(this.home)) {
        if (!/^[0-9a-f]{24}$/.test(id)) continue;
        const git = await new Store(this.home, id).config();
        if (git?.root === this.root && (git.pending || !git.paused))
          throw Error('该目录还有 Git 连接或未核验的 Git 操作，请先处理。');
      }
      const { page, local } = prev;
      const target = direction === 'merge' ? merged : direction === 'push' ? local.text : page.text;
      if (typeof target !== 'string' || target.length > MAX_TEXT_LENGTH || target.includes('\r'))
        throw Error('合并结果格式或长度不受支持。');
      encode(target, local);
      const writeRemote = target !== page.text;
      const writeLocal = target !== local.text;
      if (!writeRemote && !writeLocal) return;
      const id = randomUUID();
      const job: Backup = {
        id,
        time: Date.now(),
        site: this.site,
        root: this.root,
        local: this.local,
        raw: local.rawText,
        page,
        direction,
        target,
      };
      const changes =
        writeRemote
          ? buildTextChanges(page.text, target, { timeout: 1200, maxEditLength: 4000 })
          : undefined;
      const patch = {
        operationId: id,
        projectId: page.projectId,
        documentId: page.documentId,
        editorEpoch: page.editorEpoch,
        expectedGeneration: page.generation,
        changes: changes?.ok ? changes.value : [],
      };
      if (changes && !validateTextChanges(page.text, patch).ok)
        throw Error('变更过大、超过 256 处或需要整篇替换，请先手动缩小差异。');
      await this.recheck(prev);
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await atomic(join(this.dir, job.time + '-' + id + '.json'), serialize(job));
      await this.recheck(prev);
      await atomic(this.pending, serialize(job));
      let submitted = false;
      try {
        try {
          await this.guard(prev);
        } catch (error) {
          await unlink(this.pending);
          throw error;
        }
        if (writeRemote) {
          const reply = await this.link.request({ kind: 'apply', before: page, patch });
          if (reply.kind === 'stale') {
            await unlink(this.pending);
            throw stale();
          }
          if (reply.kind !== 'submitted') throw stale();
          submitted = true;
          progress('网页已写入 · 等待服务器核对');
          let verified = false;
          for (const wait of [250, 700, 1600, 2600]) {
            await delay(wait);
            const fresh = await this.remote();
            if (fresh.text !== target) throw stale();
            if (restriction(fresh)) continue;
            await this.guard(prev);
            verified = true;
            break;
          }
          if (!verified) throw stale();
        }
        if (writeLocal) {
          if (!writeRemote) await this.recheck(prev);
          await replace(
            this.root,
            this.local,
            local,
            target,
            () => !this.unchanged(prev.version, local.text),
          );
          progress('本地已写入 · 正在回读');
        }
        for (const wait of writeRemote ? [0, 250, 700] : [0]) {
          if (wait) await delay(wait);
          const fresh = await this.remote();
          if (fresh.text !== target || (!writeRemote && !samePage(page, fresh))) throw stale();
          if (restriction(fresh)) continue;
          const now = await readLocal(this.root, this.local);
          if (now.text !== target || this.editor()?.dirty || !this.link.connected) throw stale();
          if (!writeLocal) await this.guard(prev);
          await this.verify(fresh);
          await unlink(this.pending);
          return;
        }
        throw stale();
      } catch {
        if (!(await optional(this.pending))) throw stale();
        throw Error(
          (submitted ? '网页已写入，服务器或本地仍待核验' : '操作结果待核验') +
            '。已保留备份，请重新检查，勿重复发送。',
        );
      }
    });
  }
  async backups() {
    const files = await readdir(this.dir).catch((error) => {
      if (!missing(error)) throw error;
      return [];
    });
    return files
      .filter((f) => /^\d+-[a-f0-9-]{36}\.json$/.test(f))
      .sort()
      .reverse();
  }
  async backup(file: string) {
    if (!(await this.backups()).includes(file)) throw stale();
    return read<Backup>(join(this.dir, file));
  }
}

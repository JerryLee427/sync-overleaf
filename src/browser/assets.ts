import { assetCatalog } from './editor';
import { assetIo } from './asset-io';
import { allowedSite, objectId, samePage, type AssetRequest, type AssetOutcome, type Page } from './protocol';

type Tree = ReturnType<typeof assetCatalog>;
type File = Tree['files'][number];
type Pending = { path: string; expected: string | null; digest?: string; page: Page; size: number; tabChanges: number };
const version = (f: File) => f.type + ':' + f.id + ':' + f.hash;
const safe = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length < 4096 &&
  !p.startsWith('/') && p.split('/').every(x => x && x !== '.' && x !== '..' &&
    !/[\\\x00-\x1f\x7f:]/.test(x) && !/[. ]$/.test(x) && !/^\.git$/i.test(x));
const match = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
const reason = (e: unknown) => e instanceof Error && e.message ? e.message.slice(0, 180) : '网页文件操作失败，请检查项目后重试。';

export class AssetTab {
  private pending = new Map<string, Pending>();
  private reads = new Map<string, { path: string; version: string; digest: string; size: number }>();
  private observed = new Map<string, { version: string; digest: string }>();
  private tabChanges = 0;
  private initialized = false;
  constructor(
    private target: chrome.scripting.InjectionTarget,
    private site: string,
    private projectId: string,
    private ensureActive: () => void = () => {},
  ) {
    if (!allowedSite(site) || !objectId(projectId)) throw Error('项目不受支持。');
  }
  changed() { this.tabChanges++; }
  private async tree() {
    if (!this.initialized) {
      await this.io({ action: 'reset' });
      this.initialized = true;
    }
    this.ensureActive();
    const [result] = await chrome.scripting.executeScript({
      target: this.target, world: 'MAIN', func: () =>
        (window as unknown as { __overleafSyncAssetCatalog: typeof assetCatalog }).__overleafSyncAssetCatalog(),
    });
    const tree = result?.result;
    if (!tree || tree.projectId !== this.projectId || !objectId(tree.root) || !Array.isArray(tree.files) ||
        tree.files.length > 10000 || !Array.isArray(tree.folders) || tree.folders.length > 10000 ||
        !tree.files.every(f => safe(f.path) && objectId(f.id) && ['doc', 'file'].includes(f.type)) ||
        !tree.folders.every(f => safe(f.path) && objectId(f.id))) throw Error('网页目录无法核实，请刷新项目页。');
    return tree;
  }
  private async io(action: Record<string, unknown>) {
    this.ensureActive();
    const [result] = await chrome.scripting.executeScript({
      target: this.target, world: 'ISOLATED', func: assetIo, args: [this.site, this.projectId, action],
    });
    if (!result?.result || typeof result.result !== 'object') throw Error('网页文件操作没有返回结果。');
    return result.result as Record<string, any>;
  }
  private async waitTree(job: Pending, accept: (tree: Tree) => boolean, message: string) {
    const deadline = performance.now() + 8000;
    do {
      if (this.tabChanges !== job.tabChanges) throw Error('网页标签已切换，请重新检查。');
      let tree: Tree | undefined;
      try { tree = await this.tree(); } catch { /* The page may be refreshing its tree. */ }
      if (tree) {
        if (tree.page.projectId !== job.page.projectId || tree.page.documentId !== job.page.documentId ||
            tree.page.path !== job.page.path || tree.page.editorEpoch !== job.page.editorEpoch ||
            tree.page.generation !== job.page.generation || tree.page.text !== job.page.text)
          throw Error('网页编辑器已变化，请重新检查。');
        if (tree.writable && samePage(tree.page, job.page) && accept(tree)) return tree;
      }
      if (performance.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    } while (performance.now() < deadline);
    throw Error(message);
  }
  async handle(req: AssetRequest): Promise<AssetOutcome | { kind: 'ok' }> {
    const fail = (e: unknown, uncertain = false): AssetOutcome => ({ kind: 'asset-error', reason: reason(e), ...(uncertain ? { uncertain: true } : {}) });
    let dispatched = false;
    try {
      if (req.kind === 'asset-list') {
        const tree = await this.tree();
        return { kind: 'asset-tree', projectId: this.projectId,
          files: tree.files.map(f => ({ path: f.path, version: version(f), ...(f.size !== undefined ? { size: f.size } : {}) })),
          folders: tree.folders.map(f => f.path) };
      }
      if (req.kind === 'asset-close') {
        if (!/^[a-f0-9-]{36}$/i.test(req.id)) throw Error('任务身份无效。');
        this.pending.delete(req.id);
        this.reads.delete(req.id);
        await this.io({ action: 'close', id: req.id });
        return { kind: 'ok' };
      }
      if (req.kind === 'asset-open') {
        if (!safe(req.path)) throw Error('文件路径无效。');
        const tree = await this.tree(), f = tree.files.find(f => f.path === req.path);
        if (!f || version(f) !== req.version) throw Error('网页文件已变化，请重新检查。');
        const change = this.tabChanges;
        const opened = await this.io({ action: 'open', type: f.type, entity: f.id, path: req.path });
        const fresh = await this.tree(), next = fresh.files.find(f => f.path === req.path);
        if (change !== this.tabChanges || !next || version(next) !== req.version || !samePage(tree.page, fresh.page) ||
            !/^[a-f0-9-]{36}$/i.test(opened.id) || !/^[a-f0-9]{64}$/.test(opened.digest) ||
            !Number.isSafeInteger(opened.size) || opened.size < 0 || opened.size > 50 * 1024 * 1024) {
          if (typeof opened.id === 'string') await this.io({ action: 'close', id: opened.id }).catch(() => {});
          throw Error('读取期间网页已变化，请重新检查。');
        }
        this.reads.set(opened.id, { path: req.path, version: req.version, digest: opened.digest, size: opened.size });
        this.observed.set(req.path, { version: req.version, digest: opened.digest });
        return { kind: 'asset-opened', id: opened.id, size: opened.size };
      }
      if (req.kind === 'asset-read') {
        if (!this.reads.has(req.id) || !Number.isSafeInteger(req.offset) || req.offset < 0) throw Error('读取任务无效。');
        const chunk = await this.io({ action: 'read', id: req.id, offset: req.offset });
        if (chunk.id !== req.id || chunk.offset !== req.offset || typeof chunk.data !== 'string' ||
            chunk.data.length > 262144 || typeof chunk.done !== 'boolean') throw Error('文件读取响应无效。');
        return { kind: 'asset-data', id: req.id, offset: req.offset, data: chunk.data, done: chunk.done };
      }
      if (req.kind === 'asset-start') {
        if (!safe(req.path) || !Number.isSafeInteger(req.size) || req.size < 0 || req.size > 50 * 1024 * 1024) throw Error('文件路径或大小不受支持。');
        const tree = await this.tree(), f = tree.files.find(f => match(f.path, req.path));
        if (!tree.writable) throw Error('网页没有确认写入权限或当前编辑器状态不安全。');
        if (tree.folders.some(folder => match(folder.path, req.path))) throw Error('目标位置已有同名文件夹。');
        if (req.expected === null ? !!f : !f || f.path !== req.path || version(f) !== req.expected)
          throw Error('网页目标已变化，请重新检查。');
        if (f?.type === 'doc' && f.id === tree.page.documentId)
          throw Error('网页正在编辑这个文本文件，请通过文本同步处理，或在网页切换到其他源文件后再传输。');
        const candidate = f && this.observed.get(f.path);
        const cached = candidate && candidate.version === req.expected ? candidate : undefined;
        if (f && !cached) throw Error('覆盖前需要重新读取目标文件。');
        const start = await this.io({ action: 'start', size: req.size });
        if (!/^[a-f0-9-]{36}$/i.test(start.id)) throw Error('无法准备传输。');
        this.pending.set(start.id, { path: req.path, expected: req.expected, ...(cached ? { digest: cached.digest } : {}), page: tree.page, size: req.size, tabChanges: this.tabChanges });
        return { kind: 'asset-started', id: start.id };
      }
      if (req.kind === 'asset-chunk') {
        if (!this.pending.has(req.id) || !Number.isSafeInteger(req.offset) || req.offset < 0 ||
            typeof req.data !== 'string' || req.data.length > 262144 || !/^[A-Za-z0-9+/]*={0,2}$/.test(req.data)) throw Error('文件片段无效。');
        await this.io({ action: 'chunk', id: req.id, offset: req.offset, data: req.data });
        return { kind: 'ok' };
      }
      if (req.kind === 'asset-commit') {
        const job = this.pending.get(req.id);
        if (!job) throw Error('上传任务已失效。');
        let tree = await this.tree();
        const check = (t: Tree) => {
          const existing = t.files.find(f => match(f.path, job.path));
          if (!t.writable || this.tabChanges !== job.tabChanges || !samePage(t.page, job.page) || t.folders.some(folder => match(folder.path, job.path)) ||
              (job.expected === null ? !!existing : !existing || existing.path !== job.path || version(existing) !== job.expected))
            throw Error('网页项目或目标文件已变化，请重新检查。');
          if (existing?.type === 'doc' && existing.id === t.page.documentId)
            throw Error('网页正在编辑这个文本文件，请通过文本同步处理，或在网页切换到其他源文件后再传输。');
          return existing;
        };
        let existing = check(tree);
        if (existing) {
          const current = await this.io({ action: 'check', type: existing.type, entity: existing.id, path: existing.path });
          if (current.digest !== job.digest) throw Error('网页文件内容已变化，请重新检查。');
          tree = await this.tree();
          existing = check(tree);
        }
        const parts = job.path.split('/'), name = parts.pop()!;
        let folder = tree.root, prefix = '';
        for (const part of parts) {
          prefix = prefix ? prefix + '/' + part : part;
          const found = tree.folders.find(f => match(f.path, prefix));
          if (found && found.path !== prefix) throw Error('网页目录名称发生冲突。');
          if (found) folder = found.id;
          else {
            if (tree.files.some(f => match(f.path, prefix))) throw Error('网页中已有同名文件，无法创建目录。');
            const created = await this.io({ action: 'folder', parent: folder, name: part });
            if (!objectId(created.id)) throw Error('目录创建未确认，请重新检查。');
            folder = created.id;
            // Only poll the file tree. Never repeat the folder creation.
            tree = await this.waitTree(job, fresh => {
              // During a provider refresh the old target can briefly be
              // absent. Wait for it to reappear before validating its version.
              if (job.expected !== null && !fresh.files.some(f => match(f.path, job.path))) return false;
              check(fresh);
              const actual = fresh.folders.find(f => match(f.path, prefix));
              if (actual && (actual.path !== prefix || actual.id !== folder))
                throw Error('网页目录发生变化，请重新检查。');
              return !!actual;
            }, '网页目录创建后尚未核实，请重新检查。');
          }
        }
        await this.waitTree(job, fresh => {
          if (job.expected !== null && !fresh.files.some(f => match(f.path, job.path))) return false;
          check(fresh);
          return !parts.length || fresh.folders.some(f => f.path === parts.join('/') && f.id === folder);
        }, '网页目录尚未核实，请重新检查。');
        const change = this.tabChanges;
        dispatched = true;
        const result = await this.io({ action: 'commit', id: req.id, folder, name });
        if (typeof result.rejected === 'string') { dispatched = false; throw Error(result.rejected); }
        if (result.uncertain || !result.submitted || change !== this.tabChanges ||
            typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest))
          return fail(Error('上传结果未知，请先核验。'), true);
        // React's file tree may update after the HTTP response. Retry only
        // read-only checks; a submitted upload is never sent again.
        const deadline = performance.now() + 10000;
        do {
          if (change !== this.tabChanges) return fail(Error('网页标签已切换，请先核验上传结果。'), true);
          let fresh: Tree | undefined;
          try { fresh = await this.tree(); } catch { /* Wait for transient tree refresh. */ }
          if (fresh) {
            const p = fresh.page, before = job.page;
            if (p.projectId !== before.projectId || p.documentId !== before.documentId || p.path !== before.path ||
                p.editorEpoch !== before.editorEpoch || p.generation !== before.generation || p.text !== before.text)
              return fail(Error('网页编辑器已变化，请先核验上传结果。'), true);
            const written = samePage(p, before) ? fresh.files.find(f => f.path === job.path) : undefined;
            if (written) {
              try {
                const current = await this.io({ action: 'check', type: written.type, entity: written.id, path: written.path });
                if (current.digest === result.digest) return { kind: 'ok' };
              } catch { /* A newly created entity may not yet be readable. */ }
            }
          }
          if (performance.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        } while (performance.now() < deadline);
        return fail(Error('网页暂未显示上传结果，请先核验。'), true);
      }
      throw Error('不支持的文件操作。');
    } catch (e) { return fail(e, dispatched); }
    finally { if (req.kind === 'asset-commit') this.pending.delete(req.id); }
  }
}

import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { sha } from '../local';
import { AssetHistory, type PendingRecord } from './history';
import { assetPath, directory, maybeRead, readSource, scanLocal, targetFile, writeLocal } from './local';
import { UncertainWrite, type AssetDirection, type AssetFile, type AssetListing, type AssetSession, type LocalSelection, type RemoteSelection, type TransferItem, type TransferPlan, type TransferResult } from './types';

type Detail = { relative: string; local: string; remote: string; sourceHash?: string; beforeHash?: string | null; version?: string | null };
type PlanData = { details: Map<string, Detail>; target: string };
type ReplacementBefore = { status: TransferItem['status']; conflict: TransferItem['conflict']; sourceHash?: string; beforeHash?: string | null; version?: string | null };
export type RestorePreview = { direction: AssetDirection; local: string; remote: string; bytes: Buffer; beforeHash: string | null; target: string };
const image = (path: string) => /\.(?:pdf|png|jpe?g|gif|webp|svg|eps|tiff?|bmp)$/i.test(path);
const folded = (path: string) => path.normalize('NFC').toLowerCase();
const pathJoin = (a: string, b: string) => a ? a + '/' + b : b;
const msg = (e: unknown) => e instanceof Error ? e.message : '操作失败。';

/** A manager belongs to one project session and keeps all reviewed plans in the extension host. */
export class AssetManager {
  private readonly history: AssetHistory;
  private readonly plans = new WeakMap<TransferPlan, PlanData>();
  private readonly selections = new WeakSet<LocalSelection>();
  private readonly previews = new WeakSet<RestorePreview>();
  private running = false;
  constructor(private readonly session: AssetSession) { this.history = new AssetHistory(session.home); }

  async listRemote(): Promise<AssetListing> {
    return this.session.withWriteLock(() => this.remoteListing());
  }
  private async remoteListing(): Promise<AssetListing> {
    await this.session.current();
    const data = await this.session.remote.list();
    if (!data || !Array.isArray(data.files) || !Array.isArray(data.folders) || data.files.length > 10000)
      throw Error('网页文件清单无效。');
    const seen = new Set<string>();
    const files: AssetFile[] = [];
    for (const f of data.files) {
      try { assetPath(f.path); } catch { continue; }
      if (!f.version || typeof f.version !== 'string' || (f.size !== undefined && (!Number.isSafeInteger(f.size) || f.size < 0)))
        throw Error('网页文件信息无效。');
      const key = folded(f.path);
      if (seen.has(key)) throw Error('网页存在同名或大小写冲突，请先检查。');
      seen.add(key);
      files.push(f);
    }
    const folders = data.folders.filter(f => { try { assetPath(f); return true; } catch { return false; } });
    return { files, folders };
  }
  async scanLocal(paths: string[], mode: 'files' | 'folder') {
    const selection = await scanLocal(paths, mode);
    this.selections.add(selection);
    return selection;
  }
  private data(plan: TransferPlan) {
    const data = this.plans.get(plan);
    if (!data) throw Error('传输清单已失效，请重新选择。');
    return data;
  }
  private async file(listing: AssetListing, path: string) {
    const ancestors = path.split('/').slice(0, -1);
    let prefix = '';
    for (const part of ancestors) {
      prefix = pathJoin(prefix, part);
      if (listing.files.some(f => folded(f.path) === folded(prefix))) throw Error('目标路径的上级是文件。');
      const f = listing.folders.find(x => folded(x) === folded(prefix));
      if (f && f !== prefix) throw Error('目标文件夹存在名称冲突。');
    }
    if (listing.folders.some(f => folded(f) === folded(path))) throw Error('目标名称与文件夹冲突。');
    const matches = listing.files.filter(f => folded(f.path) === folded(path));
    if (matches.length > 1 || (matches.length && matches[0]!.path !== path)) throw Error('目标存在大小写或名称冲突。');
    return matches[0];
  }
  private async rejectInternal(path: string) {
    const storage = await realpath(this.session.home).catch(() => resolve(this.session.home));
    const rel = relative(folded(storage), folded(path));
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)))
      throw Error('不能将文件保存到插件内部存储，请选择其他目录。');
  }
  private async targetBytes(direction: AssetDirection, listing: AssetListing, detail: Detail, targetRoot: string) {
    if (direction === 'upload') {
      const f = await this.file(listing, detail.remote);
      return { bytes: f ? await this.session.remote.read(f.path, f.version) : undefined, version: f?.version ?? null };
    }
    const path = await targetFile(targetRoot, detail.relative);
    if (path !== detail.local) throw Error('目标位置发生变化，请重新选择。');
    return { bytes: await maybeRead(path), version: null };
  }
  private async protected(direction: AssetDirection, detail: Detail) {
    const paths = await this.session.protectedPaths();
    return direction === 'upload'
      ? paths.remote.some(path => folded(path) === folded(detail.remote))
      : paths.local.some(path => folded(path) === folded(detail.local));
  }
  private duplicates(plan: TransferPlan) {
    const buckets = new Map<string, TransferItem[]>();
    for (const item of plan.items.filter(x => x.selected)) {
      const key = folded(item.target); const values = buckets.get(key) ?? []; values.push(item); buckets.set(key, values);
    }
    for (const items of buckets.values()) if (items.length > 1)
      for (const item of items) {
        if (item.status === 'success' || item.status === 'uncertain' || item.status === 'protected') continue;
        item.status = 'conflict'; item.action = 'skip'; item.conflict = 'batch'; item.message = '所选文件的目标名称重复，请改名或跳过。';
      }
  }
  private async refreshDuplicates(plan: TransferPlan, data: PlanData, listing: AssetListing) {
    for (const item of plan.items) {
      if (item.selected && item.conflict === 'batch')
        await this.previewItem(plan, data.details.get(item.id)!, item, listing, data.target);
    }
    this.duplicates(plan);
  }
  private async previewItem(plan: TransferPlan, detail: Detail, item: TransferItem, listing: AssetListing, root: string) {
    item.conflict = undefined;
    if (!item.selected) { item.status = 'skipped'; item.action = 'skip'; return; }
    try {
      const src = plan.direction === 'upload'
        ? await readSource(detail.local, item.size)
        : await this.readRemoteSource(listing, detail);
      if (item.size === undefined) item.size = src.length;
      detail.sourceHash = sha(src);
      const target = await this.targetBytes(plan.direction, listing, detail, root);
      detail.beforeHash = target.bytes ? sha(target.bytes) : null;
      detail.version = target.version;
      if (await this.protected(plan.direction, detail)) {
        item.status = 'protected'; item.action = 'skip'; item.conflict = undefined; item.message = '已配对，请通过文本同步处理。';
      } else if (target.bytes) {
        item.status = 'conflict'; item.action = 'skip'; item.conflict = 'existing'; item.message = '目标已有同名文件，请选择覆盖或跳过。';
      } else { item.status = 'pending'; item.action = 'transfer'; item.message = undefined; }
    } catch (e) { item.status = 'failed'; item.action = 'skip'; item.message = msg(e); }
  }
  private async readRemoteSource(listing: AssetListing, detail: Detail) {
    const file = await this.file(listing, detail.remote);
    if (!file) throw Error('网页来源文件不存在，请刷新清单。');
    return this.session.remote.read(file.path, file.version);
  }
  async plan(direction: AssetDirection, selection: LocalSelection | RemoteSelection, target: string): Promise<TransferPlan> {
    return this.session.withWriteLock(() => this.planLocked(direction, selection, target), direction === 'download' ? target : undefined);
  }
  private async planLocked(direction: AssetDirection, selection: LocalSelection | RemoteSelection, target: string): Promise<TransferPlan> {
    if (this.running || !['upload', 'download'].includes(direction)) throw Error('传输正在进行或方向无效。');
    await this.session.current();
    const listing = await this.remoteListing();
    const root = direction === 'download' ? await directory(target) : target;
    if (direction === 'download') await this.rejectInternal(root);
    if (direction === 'upload' && target) assetPath(target);
    const plan: TransferPlan = { id: randomUUID(), direction, target: root, items: [], warnings: [] };
    const details = new Map<string, Detail>();
    const add = (source: string, rel: string, size: number | undefined, selected: boolean, local: string, remote: string) => {
      assetPath(rel); if (remote) assetPath(remote);
      const item: TransferItem = { id: randomUUID(), source, target: direction === 'upload' ? remote : local, size, selected, action: 'skip', status: 'pending' };
      plan.items.push(item); details.set(item.id, { relative: rel, local, remote });
    };
    if (direction === 'upload') {
      if (!this.selections.has(selection as LocalSelection)) throw Error('请选择本机文件。');
      const local = selection as LocalSelection;
      plan.warnings.push(...local.warnings);
      for (const f of local.files) add(f.absolute, f.path, f.size, f.selected, f.absolute, pathJoin(target, f.path));
    } else {
      const remote = selection as RemoteSelection;
      if (!remote || !Array.isArray(remote.paths) || !remote.paths.length || !['files', 'folder'].includes(remote.mode)) throw Error('请选择网页文件。');
      let files: AssetFile[];
      let folder = '';
      if (remote.mode === 'folder') {
        if (remote.paths.length !== 1 || !listing.folders.includes(remote.paths[0]!)) throw Error('网页文件夹已变化。');
        folder = remote.paths[0]!;
        files = listing.files.filter(x => x.path.startsWith(folder + '/'));
      } else {
        files = remote.paths.map(path => {
          const match = listing.files.find(x => x.path === path);
          if (!match) throw Error('网页文件已变化，请重新选择。');
          return match;
        });
      }
      for (const f of files) {
        const rel = remote.mode === 'folder' ? basename(folder) + f.path.slice(folder.length) : basename(f.path);
        const local = join(root, ...rel.split('/'));
        await this.rejectInternal(local);
        add(f.path, rel, f.size, remote.mode === 'files' || image(f.path), local, f.path);
      }
    }
    if (plan.items.length > 10000) throw Error('选择的文件超过 10000 个。');
    this.plans.set(plan, { details, target: root });
    for (const item of plan.items) await this.previewItem(plan, details.get(item.id)!, item, listing, root);
    this.duplicates(plan);
    return plan;
  }
  async decide(plan: TransferPlan, id: string, action: 'include' | 'skip' | 'replace' | 'rename', targetName?: string) {
    return this.session.withWriteLock(() => this.decideLocked(plan, id, action, targetName), plan.direction === 'download' ? plan.target : undefined);
  }
  private prepareReplacement(item: TransferItem, detail: Detail): ReplacementBefore {
    const previous = { status: item.status, conflict: item.conflict, sourceHash: detail.sourceHash,
      beforeHash: detail.beforeHash, version: detail.version };
    item.action = 'skip'; item.status = 'conflict'; item.conflict = 'existing';
    item.message = '请重新核对目标文件。';
    return previous;
  }
  private async previewReplacement(plan: TransferPlan, data: PlanData, item: TransferItem,
    detail: Detail, listing: AssetListing, previous: ReplacementBefore) {
    await this.previewItem(plan, detail, item, listing, data.target);
    if (item.status === 'conflict') {
      if (previous.status === 'conflict' && previous.conflict === 'existing' &&
          previous.sourceHash === detail.sourceHash && previous.beforeHash === detail.beforeHash && previous.version === detail.version) {
        item.action = 'replace'; item.status = 'pending'; item.conflict = undefined; item.message = undefined;
      } else item.message = '文件内容已变化，请核对后再次选择覆盖。';
    }
  }
  async decideDuplicates(plan: TransferPlan, action: 'skip' | 'replace') {
    return this.session.withWriteLock(async () => {
      if (this.running || !['skip', 'replace'].includes(action)) throw Error('传输正在进行或批量选择无效。');
      const data = this.data(plan);
      const items = plan.items.filter(item => item.selected && item.status === 'conflict' && item.conflict === 'existing');
      if (action === 'skip') {
        for (const item of items) {
          item.selected = false; item.action = 'skip'; item.status = 'skipped'; item.message = undefined; item.conflict = undefined;
        }
      } else if (items.length) {
        const pending = items.map(item => {
          const detail = data.details.get(item.id);
          if (!detail) throw Error('传输清单已失效，请重新选择。');
          return { item, detail, previous: this.prepareReplacement(item, detail) };
        });
        const listing = await this.remoteListing();
        for (const { item, detail, previous } of pending)
          await this.previewReplacement(plan, data, item, detail, listing, previous);
      }
      return plan;
    }, plan.direction === 'download' ? plan.target : undefined);
  }
  private async decideLocked(plan: TransferPlan, id: string, action: 'include' | 'skip' | 'replace' | 'rename', targetName?: string) {
    if (this.running) throw Error('传输正在进行。');
    const data = this.data(plan), item = plan.items.find(x => x.id === id), detail = data.details.get(id);
    if (!item || !detail || item.status === 'success' || item.status === 'uncertain') throw Error('该文件不可修改。');
    if (action === 'skip') {
      item.selected = false; item.action = 'skip'; item.status = 'skipped'; item.message = undefined; item.conflict = undefined;
      if (plan.items.some(x => x.conflict === 'batch'))
        await this.refreshDuplicates(plan, data, await this.remoteListing());
      return plan;
    }
    if (action === 'rename') {
      if (!targetName || targetName.includes('/') || targetName.includes('\\')) throw Error('请输入单个有效文件名。');
      assetPath(targetName);
      const prefix = detail.relative.includes('/') ? detail.relative.slice(0, detail.relative.lastIndexOf('/') + 1) : '';
      const next = prefix + targetName;
      const target = plan.direction === 'upload' ? pathJoin(data.target, next) : await targetFile(data.target, next);
      if (plan.direction === 'download') await this.rejectInternal(target);
      // Revoke any prior approval before changing the destination or doing IO.
      item.action = 'skip'; item.status = 'conflict'; item.conflict = undefined;
      item.message = '目标已更改，请重新检查并确认。';
      detail.sourceHash = undefined; detail.beforeHash = undefined; detail.version = undefined;
      detail.relative = next;
      if (plan.direction === 'upload') detail.remote = target;
      else detail.local = target;
      item.target = plan.direction === 'upload' ? detail.remote : detail.local;
    }
    // An unavailable or changed listing must never preserve an earlier approval.
    const previous = action === 'replace' ? this.prepareReplacement(item, detail) : undefined;
    item.selected = true;
    const listing = await this.remoteListing();
    if (previous) await this.previewReplacement(plan, data, item, detail, listing, previous);
    else await this.previewItem(plan, detail, item, listing, data.target);
    await this.refreshDuplicates(plan, data, listing);
    return plan;
  }
  async execute(plan: TransferPlan, options: { backup: boolean; onProgress?: (plan: TransferPlan) => void; signal?: AbortSignal }): Promise<TransferResult> {
    const data = this.data(plan);
    if (this.running) throw Error('传输正在进行。');
    if (plan.items.some(x => x.selected && x.status === 'conflict')) throw Error('请先处理所有同名文件。');
    this.running = true;
    let cancelled = false;
    try {
      for (const item of plan.items) {
        if (options.signal?.aborted) { cancelled = true; break; }
        if (!item.selected || item.action === 'skip' || item.status === 'success' || item.status === 'protected' || item.status === 'uncertain') continue;
        const detail = data.details.get(item.id)!;
        let receipt: string | undefined, written = false;
        try {
          await this.session.withWriteLock(async () => {
            await this.session.current();
            const all = await this.history.listAllUncertain();
            if (all.some(r => plan.direction === 'upload'
              ? r.site === this.session.site && r.projectId === this.session.projectId && folded(r.remote) === folded(detail.remote)
              : folded(r.local) === folded(detail.local))) throw Error('目标存在待核验的传输，请先核验。');
            if (await this.protected(plan.direction, detail)) throw Error('已配对，请通过文本同步处理。');
            if (plan.direction === 'download') await this.rejectInternal(detail.local);
            if (plan.direction === 'download' && this.session.dirty(detail.local)) throw Error('目标文件有未保存的更改。');
            const listing = await this.remoteListing();
            const src = plan.direction === 'upload' ? await readSource(detail.local, item.size) : await this.readRemoteSource(listing, detail);
            if (sha(src) !== detail.sourceHash) throw Error('来源文件已变化，请重新检查。');
            const target = await this.targetBytes(plan.direction, listing, detail, data.target);
            if ((target.bytes ? sha(target.bytes) : null) !== detail.beforeHash || (plan.direction === 'upload' && target.version !== detail.version))
              throw Error('目标文件已变化，请重新检查。');
            if (target.bytes && item.action !== 'replace') throw Error('请确认覆盖目标文件。');
            const record = { kind: this.session.kind, site: this.session.site, projectId: this.session.projectId, root: this.session.root,
              direction: plan.direction, local: detail.local, remote: detail.remote, targetHash: sha(src), beforeHash: detail.beforeHash! };
            receipt = await this.history.prepare(record, options.backup && target.bytes ? target.bytes : undefined);
            if (options.signal?.aborted) { await this.history.settle(receipt, 'failed'); receipt = undefined; throw Error('已取消。'); }
            if (plan.direction === 'upload') await this.session.remote.write(detail.remote, src, target.version);
            else await writeLocal(data.target, detail.relative, src, detail.beforeHash!, this.session.dirty);
            written = true;
            const verifiedListing = plan.direction === 'upload' ? await this.remoteListing() : { files: [], folders: [] };
            const verified = await this.targetBytes(plan.direction, verifiedListing, detail, data.target);
            if (!verified.bytes || sha(verified.bytes) !== sha(src)) throw Error('写入后校验失败，请先核验。');
            await this.history.settle(receipt, 'complete'); receipt = undefined;
          }, plan.direction === 'download' ? detail.local : undefined);
          item.status = 'success'; item.conflict = undefined; item.message = undefined;
        } catch (e) {
          if (receipt && (written || e instanceof UncertainWrite)) {
            item.status = 'uncertain'; item.receiptId = receipt; item.message = '写入结果未知，请先核验。';
          } else {
            let settled = true;
            if (receipt) try { await this.history.settle(receipt, 'failed'); } catch { settled = false; }
            if (!settled && receipt) { item.status = 'uncertain'; item.receiptId = receipt; item.message = '未决记录需要核验。'; }
            else { item.status = 'failed'; item.action = 'skip'; item.selected = false; item.conflict = undefined; item.message = msg(e); }
          }
        }
        options.onProgress?.(plan);
        if (item.status === 'uncertain') break;
      }
    } finally { this.running = false; }
    return { items: plan.items, cancelled };
  }
  async listUncertain() {
    const all = await this.history.listAllUncertain();
    return all.filter(x => (x.site === this.session.site && x.projectId === this.session.projectId) ||
      (x.direction === 'download' && folded(x.root) === folded(this.session.root)));
  }
  async verify(id: string): Promise<{ status: 'success' | 'unchanged'; message: string }> {
    const known = (await this.listUncertain()).find(x => x.id === id);
    if (!known) throw Error('未找到待核验记录。');
    return this.session.withWriteLock(async () => {
      await this.session.current();
      const record = (await this.listUncertain()).find(x => x.id === id);
      if (!record) throw Error('未找到待核验记录。');
      const hash = await this.actualHash(record);
      if (hash !== record.targetHash && hash !== record.beforeHash) throw Error('目标内容与传输前后均不一致，请人工核对。');
      await this.history.resolve(id);
      return hash === record.targetHash
        ? { status: 'success', message: '已核验：文件传输成功。' }
        : { status: 'unchanged', message: '已核验：目标保持原状，可重新选择传输。' };
    }, known.direction === 'download' ? known.local : undefined);
  }
  private async actualHash(r: PendingRecord) {
    if (r.direction === 'download') { const data = await maybeRead(r.local); return data ? sha(data) : null; }
    const listing = await this.remoteListing(), file = await this.file(listing, r.remote);
    return file ? sha(await this.session.remote.read(file.path, file.version)) : null;
  }
  async previewRestore(input: Omit<RestorePreview, 'beforeHash' | 'target'>): Promise<RestorePreview> {
    return this.session.withWriteLock(() => this.previewRestoreLocked(input), input.direction === 'download' ? input.local : undefined);
  }
  private async previewRestoreLocked(input: Omit<RestorePreview, 'beforeHash' | 'target'>): Promise<RestorePreview> {
    await this.session.current(); assetPath(input.remote);
    if (input.direction === 'download') await this.rejectInternal(input.local);
    if (input.direction === 'download' && await directory(dirname(input.local)) !== dirname(input.local))
      throw Error('目标目录位置已变化，请重新选择。');
    if (await this.protected(input.direction, { local: input.local, remote: input.remote, relative: basename(input.local) }))
      throw Error('已配对，请通过文本同步处理。');
    const record = { ...input, kind: this.session.kind, site: this.session.site, projectId: this.session.projectId,
      root: this.session.root, id: '', time: 0, beforeHash: null, targetHash: sha(input.bytes) };
    const beforeHash = await this.actualHash(record as PendingRecord);
    const preview: RestorePreview = { ...input, bytes: Buffer.from(input.bytes), beforeHash, target: input.direction === 'upload' ? input.remote : input.local };
    this.previews.add(preview); return preview;
  }
  async restore(preview: RestorePreview): Promise<void> {
    if (!this.previews.has(preview)) throw Error('恢复预览已失效。');
    this.previews.delete(preview);
    await this.session.withWriteLock(async () => {
      await this.session.current();
      const detail = { local: preview.local, remote: preview.remote, relative: basename(preview.local) };
      if (preview.direction === 'download') await this.rejectInternal(preview.local);
      if (await this.protected(preview.direction, detail)) throw Error('已配对，请通过文本同步处理。');
      if (preview.direction === 'download' && this.session.dirty(preview.local)) throw Error('目标文件有未保存的更改。');
      const listing = await this.remoteListing(), file = await this.file(listing, preview.remote);
      const pending = await this.history.listAllUncertain();
      if (pending.some(r => preview.direction === 'upload'
        ? r.site === this.session.site && r.projectId === this.session.projectId && folded(r.remote) === folded(preview.remote)
        : folded(r.local) === folded(preview.local))) throw Error('目标存在待核验的传输，请先核验。');
      const record = { kind: this.session.kind, site: this.session.site, projectId: this.session.projectId, root: this.session.root,
        direction: preview.direction, local: preview.local, remote: preview.remote, targetHash: sha(preview.bytes), beforeHash: preview.beforeHash };
      if (await this.actualHash(record as PendingRecord) !== preview.beforeHash) throw Error('目标文件已变化，请重新检查。');
      const receipt = await this.history.prepare(record);
      let written = false;
      try {
        if (preview.direction === 'upload') await this.session.remote.write(preview.remote, preview.bytes, file?.version ?? null);
        else { const root = await directory(dirname(preview.local)); await writeLocal(root, basename(preview.local), preview.bytes, preview.beforeHash, this.session.dirty); }
        written = true;
        if (await this.actualHash(record as PendingRecord) !== record.targetHash) throw Error('恢复结果需要核验。');
        await this.history.settle(receipt, 'complete');
      } catch (e) {
        if (written || e instanceof UncertainWrite) throw Error('恢复结果未知，请先核验，勿重复写入。');
        try { await this.history.settle(receipt, 'failed'); }
        catch { throw Error('恢复未决记录需要核验。'); }
        throw e;
      }
    }, preview.direction === 'download' ? preview.local : undefined);
  }
}

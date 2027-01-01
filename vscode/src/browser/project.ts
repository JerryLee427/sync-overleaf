import * as v from 'vscode';
import { localFiles, sha } from '../local';
import { SITE, CLOUD, sameFile, type ProjectRequest } from '../../../src/browser/protocol';
import { clean, ConfigStore, localList, type Config, type Mapping } from './mappings';
import { manage, modes, present, type Inventory } from './manage';
import type { BrowserSync, Direction } from './sync';
import type { Link } from './transport';
import { compare } from '../compare';
import { BindingGuard } from './transfer';
import { mkdir } from 'node:fs/promises';
import { reviewPanel } from '../review';
import { pendingDetails, type Backup, type Preview } from './sync';
import { enabledFile } from '../../../src/shared/file-types';
import { differenceLines } from '../difference-lines';

type Plan = Awaited<ReturnType<BrowserSync['scan']>>['plan'];
type Row = Mapping & { status: string; plan?: Plan; differenceLines?: number | null };
type Work = { row: Row; direction: Direction };
const action = { pull: '网页 → 本地', push: '本地 → 网页' };
const stale = () => Error('文件身份或内容已变化，请重新检查并确认配对。');
export class BrowserProject {
  private store?: ConfigStore;
  private config?: Config;
  private rows: Row[] = [];
  private inventory?: Inventory;
  private checked?: number;
  constructor(
    private home: string,
    private root: string,
    private link: Link,
    private sync: (path: string) => BrowserSync,
    private uri: v.Uri,
    private bindings: BindingGuard,
    private show: (state: string, detail?: string) => void,
    private interactive: <T>(work: () => Promise<T>) => Promise<T>,
    private forcePreview = false,
    private applyExclusive: (work: () => Promise<void>) => Promise<void> = (work) => work(),
  ) {}
  get model() {
    const inv = this.inventory;
    return {
      checked: this.checked,
      configured: !!this.config,
      projectId: this.store?.projectId || '',
      site: this.link.site ?? SITE,
      mode: modes[this.config?.mode ?? 'preview'],
      canOpen: inv?.canOpen,
      count: inv
        ? '本地 ' +
          inv.locals.length +
          ' · 网页 ' +
          inv.files.length +
          ' · 配对 ' +
          this.rows.length +
          (inv.excluded ? ' · 已过滤 ' + inv.excluded : '') +
          (inv.canOpen ? '' : ' · 缺少自动打开接口')
        : '',
      rows: this.rows.map(({ local, path, documentId, status, plan, differenceLines }) => ({
        local,
        path,
        documentId,
        status,
        differenceLines,
        kind:
          status === '待检查'
            ? 'checking'
            : status === '本轮已核验'
              ? 'verified'
              : plan?.hold
                ? 'hold'
                : !plan || plan.blocked || status !== plan.status
                  ? 'error'
                  : plan.equal
                    ? 'equal'
                    : (plan.direction ?? (plan.base ? 'conflict' : 'first')),
      })),
    };
  }
  private async request(req: ProjectRequest) {
    const out = await this.link.request(req);
    if (out.kind === 'paused') throw Error(out.reason);
    return out;
  }
  private async load() {
    try { this.bindings.assertExpectedSite(this.link.site ?? SITE); }
    catch (error) { this.link.dispose(); throw error; }
    const tree = await this.request({ kind: 'catalog' });
    if (tree.kind !== 'tree' || (this.link.projectId && tree.projectId !== this.link.projectId) ||
        (this.store && tree.projectId !== this.store.projectId)) throw stale();
    try { await this.bindings.assertExpected(this.link.site ?? SITE, tree.projectId); }
    catch (error) { this.link.dispose(); throw error; }
    this.store ??= new ConfigStore(this.home, this.root, tree.projectId, this.link.site ?? SITE);
    this.config = await this.store.load();
    const names = await localFiles(this.root, false, true),
      locals = localList(names),
      files = clean(tree.files);
    this.inventory = {
      locals,
      files,
      canOpen: tree.canOpen,
      excluded: tree.excluded + tree.files.length - files.length + names.length - locals.length,
    };
    return this.inventory;
  }
  private async inspect(p: Mapping, intent: 'verify' | 'inspect' = 'verify') {
    if (!enabledFile(p.local, this.config?.types) || !enabledFile(p.path, this.config?.types))
      throw Error('文件类型未启用，请在文件配对中调整。');
    if (!this.inventory || !present(this.inventory, p)) throw stale();
    const out = await this.request({ kind: 'fetch', file: { path: p.path, documentId: p.documentId } });
    if (out.kind !== 'copy' || !sameFile(p, out.file)) throw stale();
    const data = await this.sync(p.local).scan(
      { projectId: this.store!.projectId, path: p.path, documentId: p.documentId, text: out.text },
      out.issue,
      intent,
    );
    return { ...data, remote: out.text, source: out.active ? '网页' : '服务器' };
  }
  async check(intent: 'check' | 'edit' | 'automatic' | 'inspect' = 'check') {
    if (intent === 'inspect') {
      this.rows = [];
      this.checked = undefined;
    }
    this.show('正在读取项目清单…');
    let inv = await this.load();
    const store = this.store!;
    if (intent === 'inspect') {
      if (!this.config?.pairs.length) {
        this.show('尚未配对', '请先在 Overleaf 侧栏配对要检查的文件。');
        return;
      }
      await this.bindings.verify(store.site, store.projectId);
      return this.scanPairs(inv, this.config, 'inspect');
    }
    const conflicts = intent === 'automatic'
      ? await this.bindings.prepare(store.site, store.projectId, intent)
      : await this.interactive(() => this.bindings.prepare(store.site, store.projectId));
    if (!conflicts) { this.show('尚未配对', '已取消绑定调整，原有配对保留。'); return; }
    const resetId = this.bindings.preparedResetId;
    const freshPreview = this.forcePreview || (!!resetId && this.config?.resetId !== resetId);
    // Opening a saved project only inspects its existing mapping. If its
    // generation changes during connection, stop before any recovery UI.
    if (intent === 'automatic' && (!this.config || freshPreview || !this.link.connected)) throw stale();
    if (intent === 'edit' || !this.config || conflicts.length) {
      this.show('等待确认文件配对');
      const before = this.config;
      const next = await this.interactive(() => manage(this.uri, this.store!.projectId, inv, before,
        this.link.site === CLOUD ? 'Overleaf 官网' : '第三方平台'));
      if (next && this.link.connected) {
        const latest = await this.load();
        if (!this.link.connected || this.config?.revision !== before?.revision) throw stale();
        if (next.pairs.some((p) => !present(latest, p) &&
          !before?.pairs.some((old) => old.local === p.local && sameFile(old, p)))) throw stale();
        const saved = await this.bindings.finalize(store.site, store.projectId, conflicts, () =>
          store.save(before, next.pairs, next.excluded, freshPreview ? 'preview' : before?.mode ?? 'preview',
            next.types, resetId || before?.resetId),
          (nextConfig) => store.restore(nextConfig, before), !!resetId && before?.resetId !== resetId);
        if (!saved) throw stale();
        this.config = saved;
        this.forcePreview = false;
        inv = latest;
      } else if (!this.config || conflicts.length) {
        this.show('尚未配对', '已取消绑定调整，原有配对保留。');
        return;
      }
    }
    if (this.config && freshPreview && !this.bindings.authorized) {
      const before = this.config;
      const saved = await this.bindings.finalize(store.site, store.projectId, conflicts, () =>
        store.save(before, before.pairs, before.excluded, 'preview', before.types, resetId || before.resetId),
        (nextConfig) => store.restore(nextConfig, before), !!resetId && before.resetId !== resetId);
      if (!saved) throw stale();
      this.config = saved;
      this.forcePreview = false;
    }
    if (!this.bindings.authorized) await this.bindings.activate(store.site, store.projectId);
    await this.scanPairs(inv, this.config);
  }
  private async scanPairs(inv: Inventory, config: Config, intent: 'verify' | 'inspect' = 'verify') {
    this.rows = config.pairs.map((p) => ({ ...p, status: '待检查' }));
    let done = 0;
    for (const row of this.rows) {
      if (!this.link.connected) throw Error('已断开');
      if (done % Math.max(10, Math.ceil(this.rows.length / 100)) === 0)
        this.show('正在检查 ' + (done + 1) + ' / ' + this.rows.length, row.local);
      done++;
      if (!enabledFile(row.local, config.types) || !enabledFile(row.path, config.types)) {
        row.status = '已暂停 · 文件类型未启用';
        continue;
      }
      if (!present(inv, row)) {
        row.status = '文件缺失、重名或 ID 改变 · 请改配';
        continue;
      }
      try {
        const { plan, text, remote } = await this.inspect(row, intent);
        row.plan = plan;
        row.status = plan.status;
        row.differenceLines = plan.blocked ? undefined : differenceLines(text, remote);
      } catch (e) {
        if (!this.link.connected) throw e;
        row.status = '暂停 · ' + (e as Error).message;
      }
    }
    if (intent === 'inspect') await this.bindings.verify(config.site, config.projectId);
    this.checked = Date.now();
    const equal = this.rows.filter((r) => r.status === '已一致').length;
    const changes = this.rows.filter((r) => r.plan?.direction).length;
    this.show(
      '已检查 ' + done + ' 对',
      '一致 ' +
        equal +
        ' · 单边变化 ' +
        changes +
        ' · 待处理 ' +
        (done - equal - changes) +
        ' · ' +
        new Date().toLocaleTimeString(),
    );
  }
  async mode() {
    if (!this.config) throw Error('请先确认文件配对。');
    const items = (
      [
        ['preview', '只列出状态，仍可手动审阅处理'],
        ['receive', '仅接收网页单边变化'],
        ['auto', '按每一对的已核验共同稿判断方向，跳过首次差异与冲突'],
      ] as const
    ).map(([mode, description]) => ({ label: modes[mode], mode, description }));
    const next = await v.window.showQuickPick(items, { title: '立即同步的模式 · 只在主动触发时运行' });
    if (!next || !this.link.connected) return;
    const c = this.config;
    const store = this.store!;
    const conflicts = await this.bindings.prepare(store.site, store.projectId);
    if (!conflicts || conflicts.length) throw stale();
    const saved = await this.bindings.finalize(store.site, store.projectId, conflicts, () =>
      store.save(c, c.pairs, c.excluded, next.mode), (nextConfig) => store.restore(nextConfig, c));
    if (!saved) throw stale();
    this.config = saved;
    this.show('已切换至' + next.label, '点击立即同步时生效。');
  }
  private async review(p: Mapping): Promise<Work | 'skip' | undefined> {
    const { plan, text, remote, source } = await this.inspect(p);
    const row = this.rows.find((r) => r.local === p.local);
    if (row) {
      row.plan = plan;
      row.status = plan.status;
      row.differenceLines = plan.blocked ? undefined : differenceLines(text, remote);
    }
    if (plan.hold) {
      await this.recover(p);
      return 'skip';
    }
    const choice = await this.interactive(() => compare(this.uri, {
      localPath: p.local, remotePath: p.path, local: text, remote,
      source: (this.link.site === CLOUD ? 'Overleaf 官网' : '第三方平台') +
        ' · ' + (source === '网页' ? '网页编辑器' : '服务器副本'),
      status: plan.status, decide: !plan.blocked && !plan.equal, merge: !plan.blocked && !plan.equal,
    }));
    if (!this.link.connected) throw stale();
    if (plan.blocked || plan.equal) {
      this.show(plan.status, p.local);
      return 'skip';
    }
    if (!choice) return;
    if (choice === 'skip') return 'skip';
    if (choice === 'merge') {
      await this.openMerge(p, plan);
      return 'skip';
    }
    return { row: { ...p, status: plan.status, plan }, direction: choice };
  }
  private async focused<T>(row: Mapping, work: (sync: BrowserSync) => Promise<T>, writing = false) {
    const store = this.store, config = this.config;
    if (!store || !config || !this.link.connected ||
        !config.pairs.some((p) => p.local === row.local && sameFile(p, row)) ||
        !enabledFile(row.local, config.types) || !enabledFile(row.path, config.types)) throw stale();
    return store.locked(config, async () => {
      await this.ok({ kind: 'begin' });
      let completed = false;
      try {
        await this.ok({ kind: 'focus', file: { path: row.path, documentId: row.documentId } });
        const result = await work(this.sync(row.local));
        completed = true;
        return result;
      } finally {
        try {
          await this.ok({ kind: 'finish' });
        } catch {
          if (completed) throw Error(writing
            ? '文件已写入并核验，但未能恢复原网页文件，请重新连接并检查。'
            : '未能恢复原网页文件，请重新连接并检查。');
        }
      }
    });
  }
  private fingerprint(p: Mapping, prev: Preview) {
    return sha(JSON.stringify([this.link.site, this.store?.projectId, p.local, p.path, p.documentId,
      prev.local.rawText, prev.page.text, prev.version, ...(prev.resetId ? [prev.resetId] : [])]));
  }
  private async openMerge(p: Mapping, plan?: Plan, candidate?: string) {
    const revision = this.config?.revision;
    const before = await this.focused(p, async (sync) => sync.check());
    if (!sameFile(before.page, p) || before.page.projectId !== this.store?.projectId || before.blocked)
      throw Error(before.blocked || '文件身份已变化，请重新检查。');
    if (plan && (sha(before.local.rawText) !== plan.localHash || sha(before.page.text) !== plan.remoteHash || before.version !== plan.version))
      throw stale();
    const fingerprint = this.fingerprint(p, before);
    const id = sha(JSON.stringify([this.link.site, this.store?.projectId, p.local, p.path, p.documentId,
      ...(before.resetId ? [before.resetId] : [])]));
    const review = { id, fingerprint, local: before.local.text, remote: before.page.text,
      ...(candidate === undefined ? {} : { target: candidate }) };
    const dir = this.sync(p.local).dir;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return reviewPanel(this.uri, dir, p.local + '  ↔  ' + p.path, review, async (choice) => {
      await this.applyExclusive(async () => {
        if (choice.id !== id || choice.fingerprint !== fingerprint) throw stale();
        try {
          if (this.config?.revision !== revision) throw stale();
          await this.focused(p, async (sync) => {
            const fresh = await sync.check();
            if (!sameFile(fresh.page, p) || fresh.page.projectId !== this.store?.projectId ||
                this.fingerprint(p, fresh) !== fingerprint || fresh.blocked) throw stale();
            await sync.applyMerged(fresh, choice.text, (status) => this.show(status, p.local));
          }, true);
          const row = this.rows.find((r) => r.local === p.local && sameFile(r, p));
          if (row) { row.status = '本轮已核验'; row.plan = undefined; row.differenceLines = 0; }
          this.show('合并完成 · 两端已核验', p.local);
        } catch (e) {
          this.show('合并未完成 · 请重新检查', (e as Error).message);
          throw e;
        }
      });
    }, candidate !== undefined, undefined, false, { local: p.local, remote: p.path }, 'browser');
  }
  async restoreBackup(job: Backup, source: 'local' | 'remote' | 'target') {
    const store = this.store, config = this.config;
    if (!store || !config || !this.link.connected || job.site !== store.site || job.root !== this.root ||
        job.page.projectId !== store.projectId) throw Error('请先连接备份所属的项目和目录。');
    const pair = config.pairs.find((p) => p.local === job.local && sameFile(p, job.page));
    if (!pair) throw Error('当前项目没有与备份完全对应的文件配对，请先恢复该配对。');
    const candidate = source === 'local' ? job.raw.replace(/\r\n/g, '\n') : source === 'remote' ? job.page.text : job.target;
    return this.openMerge(pair, undefined, candidate);
  }
  async operate(which: 'review' | 'batch' | 'sync', local?: string) {
    if (!this.config) {
      await this.check();
      return;
    }
    if (which === 'review') {
      const r = local
        ? this.rows.find((p) => p.local === local)
        : (
            await v.window.showQuickPick(
              this.rows.map((r) => ({ label: r.local, description: r.status, r })),
              { title: '选择要审阅的文件' },
            )
          )?.r;
      if (!r) return;
      const c = this.config;
      await this.load();
      if (this.config?.revision !== c.revision) throw stale();
      const item = await this.review(r);
      if (item && item !== 'skip') await this.runBatch([item]);
      return;
    }
    const before = this.config;
    await this.check();
    if (this.config?.revision !== before.revision) throw stale();
    const mode = this.config.mode;
    if (which === 'sync' && mode === 'preview') return;
    const jobs: Work[] = [];
    if (which === 'batch') {
      const candidates = this.rows.filter((r) => r.plan && !r.plan.blocked && !r.plan.equal);
      if (candidates.length) {
        const selection = await v.window.showQuickPick(
          candidates.map((row) => ({
            row,
            label: row.local,
            description: row.status,
            detail: row.path,
            picked: !!row.plan?.direction,
          })),
          { canPickMany: true, title: '选择处理范围 · 单边修改按提示方向，其余逐项审阅' },
        );
        if (!selection) return;
        for (const { row } of selection) {
          if (row.plan?.direction) jobs.push({ row, direction: row.plan.direction });
          else {
            const answer = await this.review(row);
            if (!answer) return;
            if (answer !== 'skip') jobs.push(answer);
          }
        }
      }
    } else
      for (const row of this.rows) {
        const direction = row.plan?.direction;
        if (direction && (mode === 'auto' || direction === 'pull')) jobs.push({ row, direction });
      }
    if (!jobs.length) {
      void v.window.showInformationMessage('没有可按当前选择安全同步的差异。请点击列表中的文件查看详情。');
      return;
    }
    await this.runBatch(jobs);
  }
  private async ok(request: ProjectRequest) {
    if ((await this.request(request)).kind !== 'ok') throw stale();
  }
  private async recover(row: Mapping) {
    const store = this.store!, config = this.config!, sync = this.sync(row.local);
    const before = await this.focused(row, () => sync.check());
    if (!sameFile(before.page, row) || before.page.projectId !== store.projectId) throw stale();
    if (!before.canArchive) {
      if (this.link.connected) await this.check();
      return;
    }
    const acknowledged = await this.interactive(() => compare(this.uri, {
      localPath: row.local, remotePath: row.path, local: before.local.text,
      remote: before.page.text,
      source: (this.link.site === CLOUD ? 'Overleaf 官网' : '第三方平台') + ' · 网页编辑器',
      status: pendingDetails(before), acknowledge: true,
    }));
    if (acknowledged !== 'skip' || !this.link.connected) return;
    const label = '仅归档未决记录';
    if ((await v.window.showWarningMessage('已核对两端及写前备份？',
      { modal: true, detail: '仅解除待核验状态，保留备份，不重发。' }, label)) !== label) return;
    if (!this.link.connected) return;
    await this.focused(row, async () => {
      const fresh = await sync.check();
      if (!sameFile(fresh.page, row) || fresh.page.projectId !== store.projectId ||
          fresh.page.text !== before.page.text || fresh.local.rawText !== before.local.rawText ||
          fresh.version !== before.version || fresh.hold?.id !== before.hold?.id || !fresh.canArchive)
        throw stale();
      await sync.archive(fresh);
    });
    if (this.link.connected) await this.check();
  }
  private async runBatch(jobs: Work[]) {
    const store = this.store!,
      c = this.config!;
    {
      const label = '确认同步';
      for (let start = 0; start < jobs.length; start += 15) {
        const part =
          jobs.length > 15 ? ' · 清单 ' + (start / 15 + 1) + ' / ' + Math.ceil(jobs.length / 15) : '';
        if (
          (await v.window.showWarningMessage(
            '确认同步 ' + jobs.length + ' 对文件？' + part,
            {
              modal: true,
              detail: [
                (store.site === CLOUD ? 'Overleaf 官网项目 ' : '第三方平台项目 ') + store.projectId,
                this.root,
                ...jobs
                  .slice(start, start + 15)
                  .map(({ row, direction }) => action[direction] + ' · ' + row.local + ' ↔ ' + row.path),
                '目标独有的改动会丢失。逐对备份并核验，遇异常即停止。请勿操作原网页或切换 Chrome 标签页。',
              ].join('\n'),
            },
            label,
          )) !== label
        )
          return;
      }
    }
    let done = 0,
      restored = true;
    try {
      await store.locked(c, async () => {
        await this.ok({ kind: 'begin' });
        try {
          for (const item of jobs) {
            const { row, direction } = item;
            if (!c.pairs.some((p) => p.local === row.local && sameFile(p, row))) throw stale();
            this.show('正在同步 ' + (done + 1) + ' / ' + jobs.length, row.local);
            await this.ok({ kind: 'focus', file: { path: row.path, documentId: row.documentId } });
            const sync = this.sync(row.local);
            const prev = await sync.check();
            if (!sameFile(prev.page, row) || prev.page.projectId !== store.projectId) throw stale();
            const plan = (row as Row).plan!;
            if (prev.blocked || (direction === 'push' && prev.page.blocked))
              throw Error(prev.blocked || prev.page.blocked);
            if (
              plan.base !== prev.base ||
              plan.localHash !== sha(prev.local.rawText) ||
              plan.remoteHash !== sha(prev.page.text) ||
              plan.version !== prev.version || plan.resetId !== prev.resetId ||
              !localList(await localFiles(this.root, false, true)).includes(row.local)
            )
              throw stale();
            await sync.apply(prev, direction, (state) => this.show(state, row.local));
            const completed = this.rows.find((r) => r.local === row.local);
            if (completed) { completed.status = '本轮已核验'; completed.differenceLines = 0; }
            done++;
          }
        } finally {
          try {
            await this.ok({ kind: 'finish' });
          } catch {
            restored = false;
          }
        }
      });
    } catch (e) {
      const stopped = this.rows.find((r) => r.local === jobs[done]?.row.local);
      if (stopped) { stopped.status = '已停止 · 请重新检查'; stopped.differenceLines = undefined; }
      throw Error(
        '已核验 ' +
          done +
          ' 对，已停止。' +
          (e as Error).message +
          (restored ? '' : ' 原文件未恢复，请重新配对。'),
      );
    }
    if (!this.link.connected) return;
    await this.check();
    this.show(
        '本轮已核验 ' + done + ' 对',
        restored ? '已返回原网页文件，其他文件见下方。' : '请确认网页当前文件，未能恢复原选择。',
    );
  }
}

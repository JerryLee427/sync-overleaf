import { BrowserProject } from './project';
import { realpathSync } from 'node:fs';
import * as v from 'vscode';
import { join } from 'node:path';
import { localFiles, readLocal, sha } from '../local';
import { SITE, CLOUD } from '../../../src/browser/protocol';
import { siteLabel, projectLabel, BROWSER_SUPPORT, THIRD_PARTY_WARNING } from '../../../src/browser/site-label';
import { listen, type Link } from './transport';
import { BrowserSync, pendingDetails, type Backup, type Direction, type Preview } from './sync';
import { compare } from '../compare';
import { BindingGuard } from './transfer';
import type { BindingInfo } from '../bindings';
import { mkdir } from 'node:fs/promises';
import { reviewPanel } from '../review';

export interface BrowserModel {
  project?: BrowserProject['model'];
  busy: boolean;
  file?: string;
  state: string;
  detail: string;
  local: string;
  remote: string;
  connected: boolean;
  source: string;
  canPull: boolean;
  canPush: boolean;
  canArchive: boolean;
}
const normalize = (s: string) => s.normalize('NFC').toLowerCase();
export class BrowserUI {
  private project?: BrowserProject;
  private link?: Link;
  private sync?: BrowserSync;
  private preview?: Preview;
  private busy = false;
  private operation = 0;
  private display?: { state: string; detail: string };
  private remote = '';
  private code?: string;
  private bindings?: BindingGuard;
  private pendingScope = false;
  constructor(
    private home: string,
    private uri: v.Uri,
    private render: (model?: BrowserModel) => void,
    private canStart: () => Promise<void> = async () => {},
  ) {}
  get active() {
    return !!this.link || this.busy;
  }
  get working() { return this.busy; }
  get bindingIdentity() { return this.link?.connected ? this.bindings?.identity : undefined; }
  /** Snapshot the explicitly authorized project session for file transfers. */
  assetProject() {
    const link = this.link, project = this.project, guard = this.bindings;
    const identity = guard?.identity;
    if (!link?.connected || link.scope !== 'project' || !project || !guard || !identity)
      throw Error('请先完成浏览器项目连接。');
    const verify = async () => {
      if (this.link !== link || !link.connected || this.project !== project || this.bindings !== guard)
        throw Error('浏览器项目连接已变化，请重新连接。');
      await guard.verify(identity.site, identity.projectId);
    };
    const perform = async <T>(work: () => Promise<T>): Promise<T> => {
      if (this.busy) throw Error('浏览器正在处理其他操作，请稍后重试。');
      await verify();
      if (this.link !== link || this.busy) throw Error('浏览器连接或操作状态已变化。');
      this.busy = true;
      if (this.display) this.show(this.display.state, this.display.detail);
      try {
        const result = await work();
        await verify();
        return result;
      } finally {
        if (this.link === link) {
          this.busy = false;
          if (this.display) this.show(this.display.state, this.display.detail);
        }
      }
    };
    return { link, identity, verify, perform };
  }
  private show(state: string, detail = '') {
    if (!this.link) return;
    this.display = { state, detail };
    const p = this.preview,
      project = this.project?.model;
    this.render({
      busy: this.busy,
      file: p?.page.path,
      state,
      detail,
      project,
      local: this.pendingScope ? '等待选择连接范围' : project ? '项目 · ' + project.projectId : this.sync!.local,
      remote: this.remote,
      connected: this.link.connected,
      source: this.link.site === CLOUD ? 'Overleaf 官网' : this.link.connected ? '第三方平台' : '浏览器',
      canPull: !!p && !p.blocked && !p.equal,
      canPush: !!p && !p.blocked && !p.page.blocked && !p.equal,
      canArchive: !!p?.canArchive,
    });
  }
  private async clearCode() {
    const code = this.code;
    this.code = undefined;
    if (code && (await v.env.clipboard.readText()) === code) await v.env.clipboard.writeText('');
  }
  dispose() {
    this.link?.dispose();
  }
  private async run(work: () => Promise<void>) {
    if (this.busy) throw Error('请等待当前操作结束。');
    const operation = ++this.operation;
    this.busy = true;
    if (this.display) this.show(this.display.state, this.display.detail);
    try {
      await this.canStart();
      await work();
    } catch (e) {
      if (operation === this.operation) {
        this.preview = undefined;
        this.show('需重新检查', (e as Error).message);
      }
      throw e;
    } finally {
      if (operation === this.operation) {
        this.busy = false;
        if (this.display) this.show(this.display.state, this.display.detail);
      }
    }
  }
  async connect(root: string, project = false, expected?: BindingInfo, only?: Pick<BindingInfo, 'site' | 'projectId'>,
    forcePreview = false, forceProject = false) {
    if (this.active) throw Error('请先断开当前浏览器连接。');
    await this.run(async () => {
      const files = await localFiles(root, false, project);
      if (!project && !files.length) throw Error('文件夹里没有可配对的文本文件。');
      const local = project
        ? 'main.tex'
        : await v.window.showQuickPick(files, { title: '浏览器连接 · 选择已保存的本地文本文件' });
      if (!local) return;
      if (!project) await readLocal(root, local);
      const copy = '复制配对码';
      if (
        (await v.window.showInformationMessage(
            '浏览器连接 · ' + (expected || forceProject ? '整个项目' : project ? '配对项目或当前文件' : local),
          {
            modal: true,
            detail:
              (only ? '目标站点 ' + siteLabel(only.site) + '，项目 ID ' + only.projectId + '。请打开此项目并核对配对页。' :
              expected ? '目标站点 ' + siteLabel(expected.site) + '，项目 ID ' + expected.projectId + '，原目录 ' + expected.root + '。请打开此项目并核对配对页。' :
                BROWSER_SUPPORT + '请核对 Chrome 配对页显示的站点和项目。') +
              (only?.site !== CLOUD && expected?.site !== CLOUD ? THIRD_PARTY_WARNING : '') +
              '将在剪贴板放入两分钟有效的一次性配对码。请在 Chrome 打开目标项目源文件，点击同步扩展，粘贴并连接。' +
              (expected || forceProject ? '此配对码仅允许连接整个项目。' : project ? '可在配对页选择整个项目或仅当前文件。首次项目连接推荐配对，确认后仅检查。' : '此连接仅限当前文件，配对后会显示差异。'),
          },
          copy,
        )) !== copy
      )
        return;
      const link = await listen(
        () => {
          if (this.link !== link) return;
          void this.clearCode().catch(() => {});
          void (async () => {
            try {
              if (project && link.scope === 'single') {
                this.busy = true;
                this.project = undefined;
                this.show('等待选择本地文件', '请为网页当前文件选择一个已保存的本地文本文件。');
                const candidates = await localFiles(root, false, false);
                if (!candidates.length) throw Error('文件夹里没有可配对的文本文件。');
                const selected = await v.window.showQuickPick(candidates, {
                  title: '浏览器单文件 · 选择要配对的本地文本文件',
                  placeHolder: '取消将结束连接，不会改动已保存的项目配对',
                });
                if (!selected || this.link !== link || !link.connected) { link.dispose(); return; }
                await readLocal(root, selected);
                if (this.link !== link || !link.connected) return;
                setup(selected, false);
                this.busy = false;
              }
            } catch (e) {
              if (this.link === link) link.dispose();
              void v.window.showErrorMessage((e as Error).message);
              return;
            }
            this.pendingScope = false;
            void this.check().catch((e) => v.window.showErrorMessage((e as Error).message));
          })();
        },
        (old) => {
          if (this.link !== link) return;
          if (old) void v.window.showErrorMessage('请使用为同一站点构建的 0.8.2 版 Chrome 扩展和 VS Code 插件。');
          void this.clearCode().catch(() => {});
          this.operation++;
          this.busy = false;
          this.link = undefined;
          this.project = undefined;
          this.display = undefined;
          this.preview = undefined;
          this.bindings = undefined;
          this.pendingScope = false;
          this.remote = '';
          this.render();
        },
        !project ? ['single'] : expected || forceProject ? ['project'] : ['project', 'single'],
      );
      this.link = link;
      this.pendingScope = project && !expected;
      const setup = (local: string, project: boolean) => {
        const bindings = new BindingGuard(this.home, root, () => this.link === link && link.connected,
          project, expected, only, forcePreview);
        this.bindings = bindings;
        const make = (local: string) =>
          new BrowserSync(this.home, root, local, link, () => {
            const path = normalize(join(root, local));
            const open = v.workspace.textDocuments.filter((d) => {
              if (d.uri.scheme !== 'file') return false;
              if (normalize(d.uri.fsPath) === path) return true;
              try {
                return normalize(realpathSync.native(d.uri.fsPath)) === path;
              } catch {
                return false;
              }
            });
            const doc = open.find((d) => d.isDirty) ?? open[0];
            return (
              doc && { version: doc.version, dirty: doc.isDirty, text: doc.getText().replace(/\r\n/g, '\n') }
            );
          }, bindings);
        // Project history is scoped to the workspace. Actual reads always use a saved mapping.
        this.sync = make(local);
        this.project = undefined;
        if (project)
          this.project = new BrowserProject(
            this.home,
            root,
            link,
            make,
            this.uri,
            bindings,
            (state, detail) => {
              if (this.link === link) this.show(state, detail);
            },
            async <T>(work: () => Promise<T>) => {
              const operation = this.operation;
              this.busy = false;
              if (this.display) this.show(this.display.state, this.display.detail);
              try {
                const result = await work();
                if (this.operation !== operation || this.link !== link || !link.connected || this.busy)
                  throw Error('连接或项目状态已变化，请重新检查。');
                return result;
              } finally {
                if (this.operation === operation && this.link === link) {
                  this.busy = true;
                  if (this.display) this.show(this.display.state, this.display.detail);
                }
              }
            },
            forcePreview,
            (work) => this.run(work),
          );
      };
      setup(local, project);
      this.show('等待 Chrome 配对', '在原项目页点击扩展，粘贴配对码。两分钟后失效。');
      this.code = link.code;
      try {
        await v.env.clipboard.writeText(link.code);
      } catch {
        link.dispose();
        throw Error('无法复制配对码，请检查剪贴板权限。');
      }
      void v.window.showInformationMessage('配对码已复制，请在 Overleaf 官网或第三方平台项目页点击 Chrome 扩展并粘贴。');
    });
  }
  private present(p: Preview) {
    const server = {
      match: '服务器回读与网页相同',
      different: '服务器与网页不同',
      unavailable: '服务器未核验',
    }[p.page.server];
    this.show(
      p.state,
      [
        p.blocked,
        p.page.pullOnly ? '网页只读 · ' + p.page.blocked + (p.blocked ? '' : ' · 仅可拉取') : '',
        server,
        new Date().toLocaleTimeString(),
      ]
        .filter(Boolean)
        .join(' · '),
    );
  }
  private async inspect() {
    const sync = this.sync!, link = this.link;
    this.preview = undefined;
    this.show('正在核对…');
    let p = await sync.check();
    if (this.link !== link || !link?.connected) return;
    const bindings = this.bindings!;
    const site = link.site ?? SITE;
    if (!bindings.authorized) {
      const conflicts = await bindings.prepare(site, p.page.projectId, false);
      if (!conflicts) { link.dispose(); return; }
      if (conflicts.length) throw Error('单文件连接不能解除其他绑定，请先在「管理绑定」中核对。');
      await bindings.activate(site, p.page.projectId);
      // Preparing a switch changes the baseline generation. Read it again
      // before presenting or applying a single-file decision.
      p = await sync.check();
    }
    await bindings.verify(site, p.page.projectId, sync.local, p.page);
    if (this.link !== link || !link.connected) return;
    const file = p.page.path || '文件名待核实';
    this.remote =
      projectLabel(link.site ?? SITE, p.page.projectId) + '\n' + file + ' · ' + (p.page.documentId || 'ID 待核实');
    this.preview = p;
    this.present(p);
    const acknowledged = await compare(this.uri, {
      localPath: sync.local, remotePath: file, local: p.local.text,
      remote: p.page.text,
      source: (link.site === CLOUD ? 'Overleaf 官网' : '第三方平台') + ' · 网页编辑器',
      status: pendingDetails(p),
      decide: !p.blocked && !p.equal,
      acknowledge: p.canArchive,
    }, !p.blocked && !p.equal ? {
      apply: async (direction) => this.applySingle(sync, link, p, direction),
      merge: async () => this.openSingleMerge(sync, link, p),
    } : undefined);
    if (this.link !== link || !link?.connected) return;
    if (p.canArchive && acknowledged === 'skip') {
      const action = '仅归档未决记录';
      if ((await v.window.showWarningMessage('已核对两端及写前备份？', {
        modal: true, detail: '仅解除待核验状态，保留备份，不重发。',
      }, action)) !== action) return;
      if (this.link !== link || !link.connected) throw Error('连接已断开，请重新检查。');
      this.preview = undefined;
      await sync.archive(p);
      await this.inspect();
    }
  }
  private async applySingle(sync: BrowserSync, link: Link, p: Preview, direction: Direction) {
    await this.canStart();
    if (direction === 'push' && p.page.blocked) throw Error(p.page.blocked);
    const action = direction === 'push' ? '本地 → 网页' : '网页 → 本地';
    if ((await v.window.showWarningMessage(p.state + ' · ' + action + '？', {
      modal: true,
      detail: [join(sync.root, sync.local), this.remote, '将覆盖目标全文，写入前备份两份原稿。'].join('\n'),
    }, action)) !== action) return false;
    await this.canStart();
    if (this.link !== link || !link.connected) throw Error('连接已断开，请重新检查。');
    this.preview = undefined;
    await sync.apply(p, direction, (s) => this.show(s));
    const fresh = await sync.check();
    if (this.link === link && link.connected) { this.preview = fresh; this.present(fresh); }
    return true;
  }
  private singleFingerprint(sync: BrowserSync, link: Link, p: Preview) {
    return sha(JSON.stringify([link.site ?? SITE, sync.root, sync.local, p.page.projectId, p.page.path,
      p.page.documentId, p.local.rawText, p.page.text, p.version, ...(p.resetId ? [p.resetId] : [])]));
  }
  private async openSingleMerge(sync: BrowserSync, link: Link, p: Preview, candidate?: string) {
    if (this.link !== link || !link.connected || p.blocked) throw Error(p.blocked || '连接已变化，请重新检查。');
    const fingerprint = this.singleFingerprint(sync, link, p);
    const id = sha(JSON.stringify([link.site ?? SITE, sync.root, sync.local, p.page.projectId, p.page.path, p.page.documentId,
      ...(p.resetId ? [p.resetId] : [])]));
    await mkdir(sync.dir, { recursive: true, mode: 0o700 });
    return reviewPanel(this.uri, sync.dir, sync.local + '  ↔  ' + p.page.path,
      { id, fingerprint, local: p.local.text, remote: p.page.text,
        ...(candidate === undefined ? {} : { target: candidate }) }, async (choice) => {
        if (choice.id !== id || choice.fingerprint !== fingerprint) throw Error('审阅稿已变化。');
        await this.run(async () => {
          if (this.link !== link || !link.connected || this.sync !== sync) throw Error('连接已变化，请重新检查。');
          const fresh = await sync.check();
          if (fresh.blocked || this.singleFingerprint(sync, link, fresh) !== fingerprint)
            throw Error('两端内容或文件身份已变化，请重新审阅。');
          this.preview = undefined;
          await sync.applyMerged(fresh, choice.text, (state) => this.show(state));
          const after = await sync.check();
          if (this.link === link && link.connected) { this.preview = after; this.present(after); }
        });
      }, candidate !== undefined, undefined, false, { local: sync.local, remote: p.page.path }, 'browser');
  }
  async restoreBackup(job: Backup, source: 'local' | 'remote' | 'target'): Promise<void> {
    await this.run(async () => {
      const link = this.link, sync = this.sync;
      if (!link?.connected || !sync || job.site !== (link.site ?? SITE) || job.root !== sync.root)
        throw Error('请先连接备份所属的站点和本地目录。');
      if (this.project) {
        await this.project.restoreBackup(job, source);
        return;
      }
      if (job.local !== sync.local) throw Error('请先连接备份所属的本地文件。');
      const current = await sync.check();
      if (current.page.projectId !== job.page.projectId || current.page.path !== job.page.path ||
          current.page.documentId !== job.page.documentId) throw Error('请连接备份所属的网页项目和文件。');
      const candidate = source === 'local' ? job.raw.replace(/\r\n/g, '\n') : source === 'remote' ? job.page.text : job.target;
      await this.openSingleMerge(sync, link, current, candidate);
    });
  }
  async check() {
    if (!this.link?.connected) throw Error('请先在 Chrome 完成配对。');
    await this.run(() => (this.project ? this.project.check() : this.inspect()));
  }
  async projectAction(name: 'manage' | 'mode' | 'review' | 'batch' | 'sync', local?: string) {
    const p = this.project;
    if (!p || !this.link?.connected) throw Error('请先连接浏览器项目。');
    await this.run(() =>
      name === 'manage' ? p.check(true) : name === 'mode' ? p.mode() : p.operate(name, local),
    );
  }
  async trigger() {
    return this.project ? this.projectAction('sync') : this.check();
  }
  async write(direction: Direction | 'archive') {
    const p = this.preview,
      link = this.link,
      sync = this.sync;
    if (
      !p ||
      !link?.connected ||
      !sync ||
      (direction === 'push' && p.page.blocked) ||
      (direction === 'archive' ? !p.canArchive : p.blocked || p.equal)
    )
      throw Error('请先检查差异并核对当前文件，待核验时禁止写入。');
    await this.run(async () => {
      const action = { pull: '网页 → 本地', push: '本地 → 网页', archive: '仅归档未决记录' }[direction];
      const warning =
        direction === 'archive'
          ? '我已人工核对两端和备份。保留备份，结束此次待核验，不写正文。'
          : '用来源全文覆盖目标的差异，目标独有的修改会丢失。请确认已看过差异。写入前将备份两份原稿。';
      if (
        (await v.window.showWarningMessage(
          p.state + ' · ' + action + '？',
          { modal: true, detail: [join(sync.root, sync.local), this.remote, warning].join('\n') },
          action,
        )) !== action
      )
        return;
      if (!link.connected) throw Error('连接已断开，请重新检查。');
      this.preview = undefined;
      this.show('写前复核…');
      if (direction === 'archive') await sync.archive(p);
      else await sync.apply(p, direction, (d) => this.show(d));
      await this.inspect();
    });
  }
  async settings(local?: string) {
    if (this.busy) throw Error('请等待当前操作结束。');
    const link = this.link,
      project = this.project?.model,
      sync = this.sync;
    if (!link || !sync) return;
    const row = local ? project?.rows.find((r) => r.local === local) : undefined;
    if (local && !row) return;
    const items = row
      ? ['审阅文件差异', '查看配对详情', '管理文件配对', '查看写前备份']
      : [...(project?.configured ? ['更改同步模式'] : []), '查看项目详情', '查看写前备份', '断开浏览器'];
    const choice = await v.window.showQuickPick(items, {
      title: row ? row.local + ' · 文件操作' : (link.site === CLOUD ? 'Overleaf 官网' : '第三方平台') + ' · 设置与恢复',
    });
    if (!choice || link !== this.link || this.busy) return;
    if (choice === '断开浏览器') return this.dispose();
    if (choice === '更改同步模式') return this.projectAction('mode');
    if (choice === '审阅文件差异') return this.projectAction('review', local);
    if (choice === '管理文件配对') return this.projectAction('manage');
    if (choice === '查看写前备份') return v.commands.executeCommand('overleafSync.backups');
    const detail = project
      ? [
          projectLabel(link.site ?? SITE, project.projectId),
          sync.root,
          project.mode + ' · ' + project.count,
          ...(row ? ['本地 ' + row.local, '网页 ' + row.path, '文档 ID ' + row.documentId, row.status] : []),
        ]
      : [this.remote || '等待项目身份核验', join(sync.root, sync.local)];
    await v.window.showInformationMessage(row ? '文件配对详情' : (link.site === CLOUD ? 'Overleaf 官网' : '第三方平台') + ' · 项目详情', {
      modal: true,
      detail: detail.join('\n'),
    });
  }
  async history() {
    const sync = this.sync;
    if (!sync) throw Error('先连接浏览器，再查看当前工作区的备份。');
    const list = await sync.backups();
    if (!list.length) {
      void v.window.showInformationMessage('暂无浏览器写入备份。');
      return;
    }
    const selected = await v.window.showQuickPick(
      list.map((file) => ({
        file,
        label: new Date(Number(file.split('-')[0])).toLocaleString(),
        description: file.slice(-13),
      })),
      { title: '查看写入前的本地稿和网页稿 · 可复制原文手动恢复' },
    );
    if (!selected) return;
    const job = await sync.backup(selected.file);
    this.preview = undefined;
    this.show('查看写前备份', '要写入当前稿，请重新检查差异。');
    await compare(this.uri, {
      localPath: job.local, remotePath: job.page.path,
      local: job.raw, remote: job.page.text,
      source: (this.link?.site === CLOUD ? 'Overleaf 官网' : '第三方平台') + ' · 网页编辑器写前备份',
      status: '写前备份',
    });
  }
}

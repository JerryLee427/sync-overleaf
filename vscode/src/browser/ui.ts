import { BrowserProject } from './project';
import { realpathSync } from 'node:fs';
import * as v from 'vscode';
import { basename, join } from 'node:path';
import { localFiles, readLocal, sha } from '../local';
import { SITE, CLOUD } from '../../../src/browser/protocol';
import { siteLabel, projectLabel, BROWSER_SUPPORT, THIRD_PARTY_WARNING } from '../../../src/browser/site-label';
import { hasBrowserTrust, listen, type Link } from './transport';
import type { Choice, Target, TrustStore } from '../../../src/browser/client';
import { BrowserSync, pendingDetails, type Backup, type Direction, type Preview } from './sync';
import { compare } from '../compare';
import { BindingGuard } from './transfer';
import type { BindingInfo } from '../bindings';
import { mkdir } from 'node:fs/promises';
import { reviewPanel } from '../review';
import { automaticBindings } from './automatic';

type Automatic = { key: string; targets: BindingInfo[]; paused: boolean; allowed: () => boolean };
type ConnectOptions = {
  expected?: BindingInfo;
  only?: Target;
  forcePreview?: boolean;
  forceProject?: boolean;
};
type Connection = ConnectOptions & {
  root: string;
  local: string;
  project: boolean;
  automatic?: Automatic;
};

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
  passive?: 'waiting' | 'paused';
  previousChecked?: number;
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
  private waiting?: { link: Link; key: string };
  private waitingEpoch = 0;
  private passiveVisible = false;
  private paused = new Set<string>();
  private sessionRoot?: string;
  private lastChecked = new Map<string, number>();
  private ended = false;
  private bindings?: BindingGuard;
  private pendingScope = false;
  constructor(
    private home: string,
    private uri: v.Uri,
    private render: (model?: BrowserModel, detail?: string) => void,
    private trust: TrustStore,
    private workspace: () => string,
    private canStart: () => Promise<void> = async () => {},
    private connectionEnded: () => void = () => {},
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
    this.passiveVisible = false;
    this.display = { state, detail };
    const p = this.preview,
      project = this.project?.model;
    const previousChecked = this.sessionRoot && this.link.site && this.link.projectId
      ? this.lastChecked.get(this.sessionKey(this.sessionRoot, { site: this.link.site, projectId: this.link.projectId }))
      : undefined;
    this.render({
      busy: this.busy,
      file: p?.page.path,
      state,
      detail,
      project,
      local: this.pendingScope ? '等待选择连接范围' : project ? '项目 · ' + project.projectId : this.sync?.local ?? '',
      remote: this.remote,
      connected: this.link.connected,
      source: this.link.site === CLOUD ? 'Overleaf 官网' : this.link.connected ? '第三方平台' : '浏览器',
      canPull: !!p && !p.blocked && !p.equal,
      canPush: !!p && !p.blocked && !p.page.blocked && !p.equal,
      canArchive: !!p?.canArchive,
      previousChecked,
    });
  }
  stopWaiting() {
    this.waitingEpoch++;
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.link.dispose();
    if (this.passiveVisible) {
      this.passiveVisible = false;
      this.render();
    }
  }

  closeSession() {
    this.stopWaiting();
    this.link?.dispose();
  }

  dispose() {
    this.ended = true;
    this.closeSession();
  }

  disconnect(root: string) {
    this.paused.add(root);
    this.stopWaiting();
    if (this.link) this.link.disconnect();
    else this.passive(root, true);
  }

  async resume(root: string) {
    if (!this.paused.delete(root)) return false;
    this.stopWaiting();
    return await hasBrowserTrust(this.trust, this.trustKey(root)) &&
      (await automaticBindings(this.home, root)).length > 0;
  }

  private trustKey(root: string) {
    return sha(JSON.stringify([this.workspace(), root]));
  }

  private sessionKey(root: string, target: Target) {
    return JSON.stringify([root, target.site, target.projectId]);
  }

  private passive(root: string, paused: boolean, targets: Target[] = []) {
    this.passiveVisible = true;
    const checked = targets.length === 1 ? this.lastChecked.get(this.sessionKey(root, targets[0]!)) : undefined;
    this.render({
      passive: paused ? 'paused' : 'waiting',
      busy: false,
      state: paused ? '本次已断开' : '等待打开对应项目',
      detail: paused
        ? '本次已断开，下次打开项目时自动连接。也可现在重新连接。'
        : '在 Chrome 打开已绑定的项目。两端就绪后会自动连接并检查。' +
          (checked ? ' 上次检查 ' + new Date(checked).toLocaleTimeString() + '。' : ''),
      local: basename(root),
      connected: false,
      source: '浏览器',
      remote: '',
      canPull: false, canPush: false, canArchive: false,
    });
  }

  async refreshAutomatic(root: string, allowed: () => boolean) {
    if (this.ended || this.active || !allowed()) return false;
    const epoch = this.waitingEpoch;
    const valid = () => !this.ended && !this.active && allowed() && this.waitingEpoch === epoch;
    const trusted = await hasBrowserTrust(this.trust, this.trustKey(root));
    if (!valid()) return false;
    const targets = trusted ? await automaticBindings(this.home, root) : [];
    if (!valid()) return false;
    const paused = this.paused.has(root);
    if (!targets.length) {
      if (this.waiting || (!paused && this.passiveVisible)) this.stopWaiting();
      if (paused && !this.passiveVisible) this.passive(root, true);
      return trusted;
    }
    const key = JSON.stringify([root, paused, targets.map((b) => [b.site, b.projectId, b.revision])]);
    if (this.waiting?.key === key) return true;
    this.stopWaiting();
    await this.openConnection({ root, project: true, local: 'main.tex',
      automatic: { key, targets, paused, allowed } });
    return true;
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
  async reconnect(root: string) {
    const link = this.link;
    if (!link?.connected || !link.site || !link.projectId || !link.scope || this.sessionRoot !== root)
      throw Error('无法核对原连接，请先断开，再从原项目重新连接。');
    const project = link.scope === 'project';
    const only = { site: link.site, projectId: link.projectId };
    this.closeSession();
    await this.connect(root, project, { only, forceProject: project });
  }

  async connect(root: string, project = false, options: ConnectOptions = {}) {
    if (this.active) throw Error('请先断开当前浏览器连接。');
    this.stopWaiting();
    await this.run(async () => {
      let local = 'main.tex';
      if (!project) {
        const files = await localFiles(root, false, false);
        if (!files.length) throw Error('文件夹里没有可配对的文本文件。');
        const selected = await v.window.showQuickPick(files, { title: '浏览器连接 · 选择已保存的本地文本文件' });
        if (!selected) return;
        await readLocal(root, selected);
        local = selected;
      }
      await this.openConnection({ ...options, root, local, project });
    });
  }

  private async openConnection(spec: Connection) {
    const { root, local, project, expected, only, forcePreview, forceProject, automatic } = spec;
    const epoch = this.waitingEpoch;
    const current = () => !this.ended && (automatic
      ? this.waitingEpoch === epoch && automatic.allowed() && this.waiting?.link === link
      : this.link === link);
    const target = only ?? expected;
    const targets = automatic?.targets ?? (target ? [target] : []);
    const scopes = !project ? ['single'] as const :
      automatic || expected || forceProject ? ['project'] as const : ['project', 'single'] as const;
    const waitingMessage = BROWSER_SUPPORT + '请在原项目页点击 Chrome 扩展，选择连接范围并确认。';
    const confirm = async (choice: Choice, sas: string) => {
      if (!current()) return false;
      await this.canStart();
      if (!current()) return false;
      if (automatic) {
        if (this.paused.has(root) !== (choice.resume === true)) return false;
        const match = automatic.targets.find((item) => item.site === choice.site && item.projectId === choice.projectId);
        if (!match || choice.scope !== 'project') return false;
        const saved = await automaticBindings(this.home, root);
        return current() && saved.some((item) => item.site === match.site &&
          item.projectId === match.projectId && item.revision === match.revision);
      }

      const action = '确认连接';
      const answer = await v.window.showInformationMessage('确认浏览器连接', {
        modal: true,
        detail: [
          '本地目录 ' + root,
          projectLabel(choice.site, choice.projectId),
          '连接范围 ' + (choice.scope === 'project' ? '整个项目' : project ? '仅当前文件' : local),
          ...(sas ? ['请确认两端显示相同的验证标识 ' + sas] : []),
          ...(choice.site === CLOUD ? ['Overleaf 官网仍为实验功能，请先用测试项目确认。'] : [THIRD_PARTY_WARNING]),
        ].join('\n'),
      }, action);
      if (answer !== action || !current()) return false;
      await this.canStart();
      return current();
    };

    const link = await listen(
      () => {
        if (!current()) { link.dispose(); return; }
        this.waiting = undefined;
        this.link = link;
        this.sessionRoot = root;
        if (link.scope === 'project') this.paused.delete(root);
        else this.paused.add(root);
        void checked();
      },
      (old, manuallyDisconnected) => {
        if (this.waiting?.link === link) {
          this.waiting = undefined;
          if (!this.ended && automatic?.allowed()) this.passive(root, this.paused.has(root), targets);
          if (!this.ended) this.connectionEnded();
          return;
        }
        if (this.link !== link) return;
        if (manuallyDisconnected) this.paused.add(root);
        const checkedAt = this.project?.model.checked;
        if (checkedAt && link.site && link.projectId)
          this.lastChecked.set(this.sessionKey(root, { site: link.site, projectId: link.projectId }), checkedAt);
        this.operation++;
        this.busy = false;
        this.link = undefined;
        this.sessionRoot = undefined;
        this.project = undefined;
        this.sync = undefined;
        this.display = undefined;
        this.preview = undefined;
        this.bindings = undefined;
        this.pendingScope = false;
        this.remote = '';
        if (this.ended) return;
        if (this.paused.has(root)) this.passive(root, true, targets);
        else if (automatic?.allowed()) this.passive(root, false, targets);
        else this.render(undefined, old
          ? '请将两个扩展更新为同一站点构建的 0.9.1 版。'
          : '连接已结束，文件配对和备份已保留。');
        this.connectionEnded();
      },
      scopes,
      {
        label: basename(root), manual: !automatic,
        targets: targets.map(({ site, projectId }) => ({ site, projectId })),
        paused: automatic?.paused ?? false,
        store: this.trust, trustKey: this.trustKey(root), confirm,
        onComparison: (comparison) => {
          if (!automatic && current() && !link.connected) this.show('等待 Chrome 连接',
            comparison ? '请核对 Chrome 显示的验证标识 ' + comparison + '，然后在 Chrome 确认。' : waitingMessage);
        },
      },
    );
    if (this.ended || this.waitingEpoch !== epoch ||
        (automatic && (!automatic.allowed() || this.active))) {
      link.dispose();
      return;
    }
    if (automatic) {
      this.waiting = { link, key: automatic.key };
      this.passive(root, automatic.paused, targets);
    } else {
      this.link = link;
      this.sessionRoot = root;
      this.pendingScope = project;
      this.show('等待 Chrome 连接', waitingMessage);
    }

    const setup = (local: string, project: boolean) => {
      const bindings = new BindingGuard(this.home, root, () => this.link === link && link.connected,
        project, expected, only ?? (link.site && link.projectId ? { site: link.site, projectId: link.projectId } : undefined), forcePreview);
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
    const checked = async () => {
      const actualProject = link.scope === 'project';
      try {
        if (project && !actualProject) {
          this.busy = true;
          this.show('等待选择本地文件', '请为网页当前文件选择一个已保存的本地文本文件。');
          const candidates = await localFiles(root, false, false);
          if (!candidates.length) throw Error('文件夹里没有可配对的文本文件。');
          const selected = await v.window.showQuickPick(candidates, {
            title: '浏览器单文件 · 选择要配对的本地文本文件',
            placeHolder: '取消将结束连接，已保存的项目配对会保留',
          });
          if (!selected || this.link !== link || !link.connected) { link.dispose(); return; }
          await readLocal(root, selected);
          if (this.link !== link || !link.connected) return;
          setup(selected, false);
          this.busy = false;
        } else setup(local, actualProject);
        this.pendingScope = false;
        await this.check(automatic ? 'automatic' : 'check');
      } catch (error) {
        if (this.link !== link) return;
        this.pendingScope = false;
        this.busy = false;
        this.show('需重新检查', (error as Error).message);
        if (!automatic) void v.window.showErrorMessage((error as Error).message);
      }
    };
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
  private async inspect(intent: 'check' | 'inspect' = 'check') {
    const sync = this.sync!, link = this.link;
    this.preview = undefined;
    this.show('正在核对…');
    const readOnly = intent === 'inspect';
    const bindings = this.bindings!;
    if (readOnly && !bindings.authorized) throw Error('请先完成当前文件的浏览器连接。');
    let p = await sync.check(readOnly ? 'inspect' : 'verify');
    if (this.link !== link || !link?.connected) return;
    const site = link.site ?? SITE;
    if (!bindings.authorized) {
      const conflicts = await bindings.prepare(site, p.page.projectId, 'single');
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
    const comparison = {
      localPath: sync.local, remotePath: file, local: p.local.text,
      remote: p.page.text,
      source: (link.site === CLOUD ? 'Overleaf 官网' : '第三方平台') + ' · 网页编辑器',
      status: pendingDetails(p),
    };
    if (readOnly) {
      this.present(p);
      await compare(this.uri, comparison);
      return;
    }
    this.preview = p;
    this.present(p);
    const acknowledged = await compare(this.uri, {
      ...comparison,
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
  async check(intent: 'check' | 'automatic' | 'inspect' = 'check') {
    const link = this.link;
    if (!link?.connected) throw Error('请先在 Chrome 完成连接。');
    await this.run(async () => {
      if (this.link !== link || !link.connected)
        throw Error('浏览器连接已变化，请重新检查差异。');
      const project = this.project;
      if (intent === 'inspect' && project) {
        await v.commands.executeCommand('overleafSync.files.focus');
        if (this.link !== link || !link.connected)
          throw Error('浏览器连接已变化，请重新检查差异。');
      }
      if (project) await project.check(intent);
      else await this.inspect(intent === 'inspect' ? intent : 'check');
      if (intent === 'inspect' && (this.link !== link || !link.connected))
        throw Error('浏览器连接已变化，请重新检查差异。');
    });
  }
  async projectAction(name: 'manage' | 'mode' | 'review' | 'batch' | 'sync', local?: string) {
    const p = this.project;
    if (!p || !this.link?.connected) throw Error('请先连接浏览器项目。');
    await this.run(() =>
      name === 'manage' ? p.check('edit') : name === 'mode' ? p.mode() : p.operate(name, local),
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
    if (choice === '断开浏览器' && this.sessionRoot) return this.disconnect(this.sessionRoot);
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

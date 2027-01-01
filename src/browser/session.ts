import { ProjectTab } from './project';
import { AssetTab } from './assets';
import type { AssetRequest, EditorRequest, RemoteFile, ProjectRequest } from './protocol';
import { diagnosticLines, type Flags } from './checks';
import { download } from './download';
import { NavigationLog, type NavigationSummary } from './navigation-log';
import { project, validPage, samePage, type Page, type Request, type Outcome } from './protocol';
import type { editorAction } from './editor';
import type { Target } from './client';
import { validateTextChanges } from '../page-bridge/controller';

type EditorSnapshot = Page & { flags?: Partial<Flags> };
export type Identity = Pick<Page, 'projectId' | 'documentId' | 'path' | 'blocked' | 'pullOnly'> & { site: string };
export type Diagnostic = { result: string; tone: string; checks: string };
type Update = {
  identity?: Identity;
  diagnostic?: Diagnostic;
  navigation?: NavigationSummary;
};

const fail = () => Error('无法核对编辑器。请打开项目中的源文件，必要时刷新后重试。');
type Binding = { page: EditorSnapshot; target: chrome.scripting.InjectionTarget; site: string };

async function editorRead(target: chrome.scripting.InjectionTarget, request: EditorRequest) {
  const [result] = await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    args: [request],
    func: (req: EditorRequest) =>
      (window as unknown as { __overleafSyncEditorV1: typeof editorAction }).__overleafSyncEditorV1(req),
  });
  return result?.result;
}

export async function bind(tabId: number, expected: Target): Promise<Binding> {
  const [top] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => location.href,
  });
  if (!top?.documentId || !top.result || project(top.result) !== expected.projectId ||
      new URL(top.result).origin !== expected.site) throw fail();
  const target = { tabId, documentIds: [top.documentId] };
  const page = await editorRead(target, { kind: 'read' });
  if (!page || typeof page === 'string' || !validPage(page) || page.projectId !== expected.projectId)
    throw fail();
  return { page, target, site: expected.site };
}

export class Session {
  private active = true;
  private busy = false;
  private tree?: ProjectTab;
  private assets?: AssetTab;
  private checked: { page: Page; time: number } | undefined;
  private bound: EditorSnapshot;
  constructor(private binding: Binding, private publish: (value: Update) => void) {
    this.bound = { ...binding.page, text: '' };
    // Keep identities for this session. Text is fetched fresh for each operation.
    binding.page = this.bound;
  }
  get identity(): Identity {
    const { projectId, documentId, path, blocked, pullOnly } = this.bound;
    return { site: this.binding.site, projectId, documentId, path, blocked, ...(pullOnly ? { pullOnly } : {}) };
  }
  close() {
    this.active = false;
    this.checked = undefined;
  }
  changed() {
    this.tree?.changed();
    this.assets?.changed();
  }
  private ensureActive = () => {
    if (!this.active) throw fail();
  };
  private async invoke(req: EditorRequest) {
    this.ensureActive();
    this.tree?.ensure();
    const guard = this.tree?.guard;
    return editorRead(this.binding.target, { ...req, ...(guard !== undefined ? { guard } : {}) });
  }
  private current = async (opened?: RemoteFile, rescan = false): Promise<EditorSnapshot> => {
    const p = await this.invoke({ kind: 'read' });
    this.ensureActive();
    if (!p || typeof p === 'string' || !validPage(p) || p.projectId !== this.bound.projectId ||
        (!rescan && (p.documentId !== (opened ?? this.bound).documentId ||
          p.path !== (opened ?? this.bound).path || (!opened && p.editorEpoch !== this.bound.editorEpoch))))
      throw fail();
    if (opened || rescan) {
      this.bound = { ...p, text: '' };
      this.publish({ identity: this.identity });
    }
    return p;
  };
  private async serverRead(first: Page) {
    this.ensureActive();
    const [check] = await chrome.scripting.executeScript({
      target: this.binding.target,
      world: 'ISOLATED',
      func: download,
      args: [{ projectId: first.projectId, documentId: first.documentId, path: first.path, text: first.text }, this.binding.site],
    });
    return check?.result ?? { server: 'unavailable' as const, reason: '隔离脚本未返回检查结果' };
  }
  private report(page: EditorSnapshot, reason: string, match: boolean) {
    const access = page.blocked && !page.pullOnly ? '仅预览' : page.pullOnly ? '仅可拉取' : '可双向';
    this.publish({
      diagnostic: {
        result: reason + ' · ' + (match ? access : '仅预览'),
        tone: match && !page.blocked ? 'good' : reason.includes('正在') ? '' : 'bad',
        checks: diagnosticLines(page.flags ?? {}),
      },
    });
  }
  async diagnose() {
    if (this.busy) return;
    try {
      const first = await this.current();
      this.report(first, '正在下载服务器副本…', false);
      const receipt = await this.serverRead(first);
      const fresh = await this.current();
      const unchanged = samePage(first, fresh);
      this.report(fresh, unchanged ? receipt.reason : '读取期间编辑器状态变化，请重查',
        unchanged && receipt.server === 'match');
    } catch {
      this.publish({ diagnostic: { result: fail().message, tone: 'bad', checks: '' } });
    }
  }
  // A verified read authorizes only the next request in this session. Retain the
  // final identity comparison and dispatch together in the site's MAIN world.
  async handle(req: Request): Promise<Outcome> {
    this.ensureActive();
    if (this.busy) throw fail();
    this.busy = true;
    const prior = this.checked;
    this.checked = undefined;
    try {
      const { site, target } = this.binding;
      if (req.kind.startsWith('asset-')) {
        this.assets ??= new AssetTab(target, site, this.bound.projectId, this.ensureActive);
        return await this.assets.handle(req as AssetRequest);
      }
      if (req.kind !== 'apply' && req.kind !== 'read') {
        if (req.kind === 'catalog' && !this.tree) {
          const log = new NavigationLog(navigation => this.publish({ navigation }));
          this.tree = new ProjectTab(target, this.bound.projectId, site, this.current, log, this.ensureActive);
        }
        if (!this.tree) throw fail();
        return await this.tree.handle(req as ProjectRequest);
      }
      if (this.tree && this.tree.guard === undefined) throw fail();
      if (this.tree) await this.tree.verify(this.bound);
      const first = await this.current();
      if (req.kind === 'apply' &&
          (first.blocked || !samePage(first, req.before) || !validateTextChanges(first.text, req.patch).ok))
        return { kind: 'stale' };
      if (req.kind === 'read') {
        const { server, reason } = await this.serverRead(first);
        const fresh = await this.current();
        const unchanged = samePage(first, fresh);
        if (this.tree && (!unchanged || server !== 'match' || (fresh.blocked && !fresh.pullOnly))) {
          this.tree.log.stage = '独立回读';
          this.tree.log.record(!unchanged ? 'readback' : server !== 'match' ? 'save' : 'blocked');
        }
        this.report(fresh, unchanged ? reason : '编辑器已变化，请重新检查', unchanged && server === 'match');
        // Do not forward diagnostics or extra data from the page to VS Code.
        const { projectId, documentId, path, text, editorEpoch, generation, blocked, pullOnly } = fresh;
        const page: Page = { projectId, documentId, path, text, editorEpoch, generation, blocked, pullOnly: pullOnly === true };
        if (unchanged && server === 'match' && !fresh.blocked)
          this.checked = { page, time: performance.now() };
        return { kind: 'page', snapshot: { ...page, server: unchanged ? server : 'unavailable' } };
      }
      if (!prior || performance.now() - prior.time > 3000 || !samePage(first, prior.page))
        return { kind: 'stale' };
      const result = await this.invoke(req);
      return { kind: result === 'submitted' || result === 'stale' ? result : 'uncertain' };
    } finally {
      this.busy = false;
    }
  }
}

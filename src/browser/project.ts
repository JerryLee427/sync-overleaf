import { NavigationError, NavigationLog, resultCode, type Reason } from './navigation-log';
import type { Navigation, navigate } from './editor';
import { download } from './download';
import {
  allowedSite,
  validFile,
  sameFile,
  validPage,
  type ProjectRequest,
  type Outcome,
  type Page,
  type RemoteFile,
} from './protocol';

export class ProjectTab {
  private batch: undefined | { original: RemoteFile; guard: number; tabChanges: number };
  private tabChanges = 0;

  changed() {
    this.tabChanges++;
  }
  constructor(
    private target: chrome.scripting.InjectionTarget,
    readonly id: string,
    readonly site: string,
    private read: (file?: RemoteFile, rescan?: boolean) => Promise<Page>,
    readonly log = new NavigationLog(),
    private ensureActive: () => void = () => {},
  ) {
    if (!allowedSite(site)) throw new Error('站点不受支持');
  }
  get guard() {
    return this.batch?.guard;
  }
  ensure() {
    this.ensureActive();
    if (this.batch && this.batch.tabChanges !== this.tabChanges) throw new NavigationError('tab');
  }
  private async nav(req: Navigation) {
    this.ensure();
    const [value] = await chrome.scripting.executeScript({
      target: this.target,
      world: 'MAIN',
      args: [req],
      func: (r: Navigation) =>
        (window as unknown as { __overleafSyncNavigation: typeof navigate }).__overleafSyncNavigation(r),
    });
    const tree = value?.result;
    if (req.kind === 'open') this.log.attempt = tree?.attempt;
    this.ensure();
    if (!tree) throw new NavigationError('script');
    if (req.kind === 'open' && tree.attempt?.result !== 'ready')
      throw new NavigationError(tree.attempt ? resultCode(tree.attempt) : 'script');
    if (this.batch && this.batch.guard !== tree.guard) throw new NavigationError('input');
    if (
      tree.projectId !== this.id ||
      !Number.isSafeInteger(tree.guard) ||
      tree.guard < 0 ||
      !Array.isArray(tree.files) ||
      tree.files.length > 10000 ||
      !tree.files.every(validFile) ||
      !Number.isSafeInteger(tree.excluded)
    )
      throw new NavigationError('tree');
    return tree;
  }
  async verify(bound: Page) {
    this.log.stage = '写前检查';
    try {
      if (!(await this.nav({ kind: 'list' })).files.some((f) => sameFile(f, bound)))
        throw new NavigationError('identity');
    } catch (e) {
      this.log.record(e instanceof NavigationError ? e.code : 'script', true);
      throw e;
    }
  }
  async handle(req: ProjectRequest): Promise<Outcome> {
    const tracing = ['begin', 'focus', 'finish'].includes(req.kind);
    if (req.kind === 'begin') this.log.start();
    const paused = (reason: string, code: Reason = 'tree'): Outcome => {
      if (tracing) this.log.record(code, true);
      return { kind: 'paused', reason };
    };
    let problem: Reason = 'script';
    try {
      if (tracing) this.log.stage = '核对清单';
      const tree = await this.nav({ kind: 'list' });
      if (req.kind === 'catalog') {
        if (this.batch) throw Error();
        await this.read(undefined, true);
        return {
          kind: 'tree',
          projectId: this.id,
          files: tree.files.map(({ documentId, path }) => ({ documentId, path })),
          excluded: tree.excluded,
          canOpen: tree.canOpen === true,
        };
      }
      if (tracing) this.log.stage = '核对当前页';
      problem = 'identity';
      const page = await this.read();
      if (req.kind === 'begin') {
        if (this.batch || !validFile(page) || (page.blocked && !page.pullOnly))
          return paused(page.blocked || '请检查当前源文件', 'source');
        this.batch = {
          guard: tree.guard,
          original: { documentId: page.documentId, path: page.path },
          tabChanges: this.tabChanges,
        };
        return { kind: 'ok' };
      }
      const file = 'file' in req ? req.file : this.batch?.original;
      if (!validFile(file) || !tree.files.some((f) => sameFile(f, file)))
        return paused('文件树已变化，请刷新配对');
      if (req.kind === 'fetch') {
        const [response] = await chrome.scripting.executeScript({
          target: this.target,
          world: 'ISOLATED',
          func: download,
          args: [{ projectId: this.id, path: file.path, documentId: file.documentId }, this.site],
        });
        const receipt = response?.result;
        const active = sameFile(page, file);
        const fresh = await this.read();
        if (!(await this.nav({ kind: 'list' })).files.some((f) => sameFile(f, file)))
          return paused('文档身份已变化');
        if (receipt?.text === undefined && !active) return paused(receipt?.reason || '无法下载');
        const issue =
          receipt?.text === undefined
            ? receipt?.reason || '无法下载'
            : active && fresh.text !== receipt.text
              ? '网页与服务器不同'
              : active && !fresh.pullOnly
                ? fresh.blocked
                : '';
        return { kind: 'copy', file, text: active ? fresh.text : receipt!.text!, issue, active };
      }
      if (!this.batch) return paused('请开始新一轮检查');
      if (!sameFile(file, page)) {
        if (!tree.canOpen) return paused('当前版本缺少按 ID 打开接口', 'missing');
        if (page.blocked && !page.pullOnly) return paused(page.blocked, 'source');
        this.log.stage = '核对原稿';
        this.log.attempt = undefined;
        problem = 'save';
        const [receipt] = await chrome.scripting.executeScript({
          target: this.target,
          world: 'ISOLATED',
          func: download,
          args: [page, this.site],
        });
        if (receipt?.result?.server !== 'match')
          return paused(receipt?.result?.reason || '当前文档未保存', 'save');
        this.log.stage = req.kind === 'finish' ? '恢复原文档' : '打开目标';
        this.log.record('waiting');
        problem = 'script';
        const res = await this.nav({ kind: 'open', file, guard: tree.guard, before: page });
        if (req.kind !== 'finish') this.log.stage = '复核目标';
        problem = 'readback';
        const next = await this.read(file);
        if (!validPage(next) || !sameFile(next, file) || next.editorEpoch !== res.epoch)
          throw new NavigationError('readback');
        this.log.record('ready');
      }
      return { kind: 'ok' };
    } catch (e) {
      const failure = e instanceof NavigationError ? e : new NavigationError(problem);
      return paused(failure.message + '，请查看 Chrome 连接页的切换诊断。', failure.code);
    } finally {
      if (req.kind === 'finish') this.batch = undefined;
    }
  }
}

import * as v from 'vscode';
import { CLOUD, allowedSite, objectId } from '../../../src/browser/protocol';
import { projectLabel } from '../../../src/browser/site-label';
import {
  assertNoNestedPairConflicts, browserResetId, browserRevision, consumeGitResetId, gitResetId, listBindings, markBrowserSwitch, projectGuardDir, releaseBindingPrelocked, withBindingIndex, withBindingRoots,
  withReleaseBindingLocks,
  type BindingInfo,
} from '../bindings';
import { browserDir, withLock } from '../store';

const rootKey = (root: string) => root.normalize('NFC').toLowerCase();
const sameRoot = (a: string, b: string) => rootKey(a) === rootKey(b);
const stale = () => Error('绑定记录、配对或连接已变化，请重新连接并核对。');
export function bindingConflicts(records: BindingInfo[], root: string, site: string, projectId: string) {
  return records.filter((record) => record.kind === 'browser'
    ? record.site === site && record.projectId === projectId && !sameRoot(record.root, root)
    : !record.paused && (sameRoot(record.root, root) || (site === CLOUD && record.projectId === projectId)));
}
function fingerprint(records: BindingInfo[]) {
  return records.map((r) => [r.kind, r.site, r.projectId, rootKey(r.root), r.revision].join('\0')).sort().join('\n');
}
function describe(root: string, site: string, id: string, conflicts: BindingInfo[]) {
  return [
    '新连接 ' + projectLabel(site, id),
    '当前目录 ' + root,
    '冲突绑定共 ' + conflicts.length + ' 条',
    ...conflicts.flatMap((r) => [
      '',
      (r.kind === 'git' ? 'Overleaf Git' : '浏览器') + ' · ' + projectLabel(r.site, r.projectId),
      '原目录 ' + r.root,
      '模式 ' + ({auto: '自动双向', receive: '仅接收', preview: '仅检查'} as const)[r.mode] +
        ' · ' + (r.pending ? '存在待核验' : '无待核验'),
      ...r.pairs.slice(0, 8).map((pair) => pair.local + ' ↔ ' + pair.path + (pair.documentId ? ' · ' + pair.documentId : '')),
      ...(r.pairs.length > 8 ? ['其余 ' + (r.pairs.length - 8) + ' 对请在「管理绑定」中查看'] : []),
      ...(r.pending ? ['请在 VS Code 中打开原目录，重新连接原项目，查看待核验记录和写前备份并完成核对。'] : []),
    ]),
    '',
    '解除会归档配对记录并保留备份，不删除正文。',
  ].join('\n');
}
export class BindingGuard {
  private current?: { site: string; projectId: string; revision: string; resetId: string; gitReset: string };
  private planned: { site: string; projectId: string; revision: string; resetId: string; gitReset: string } | undefined;
  constructor(private readonly home: string, private readonly root: string, private readonly connected: () => boolean,
    private readonly projectSession = false, private expected?: BindingInfo,
    private readonly only?: Pick<BindingInfo, 'site' | 'projectId'>, private switching = false) {}
  private valid(site: string, id: string) {
    if (!allowedSite(site) || !objectId(id) || !this.connected()) throw stale();
    if (this.only && (this.only.site !== site || this.only.projectId !== id))
      throw Error('连接的站点或项目与重新开始的项目不符，请打开正确项目。');
  }
  assertTarget(site: string, id: string) { this.valid(site, id); }
  get authorized() { return !!this.current; }
  get identity() { return this.current && { site: this.current.site, projectId: this.current.projectId, root: this.root }; }
  get preparedResetId() { return this.planned?.resetId ?? ''; }
  assertExpectedSite(site: string) {
    if (this.only && this.only.site !== site) throw Error('连接站点与重新开始的项目不符，请打开正确项目。');
    if (this.expected && this.expected.site !== site) throw Error('连接站点与所选绑定不符，已停止换绑。');
  }
  async assertExpected(site: string, id: string) {
    this.valid(site, id);
    if (!this.expected) return;
    const expected = this.expected;
    if (expected.kind !== 'browser' || expected.site !== site || expected.projectId !== id ||
        sameRoot(expected.root, this.root)) throw Error('连接的站点或项目与所选绑定不符，已停止换绑。');
    const match = (await listBindings(this.home)).find((record) =>
      record.kind === expected.kind && record.site === expected.site && record.projectId === expected.projectId &&
      sameRoot(record.root, expected.root));
    if (!match || match.revision !== expected.revision || match.pending)
      throw Error('所选旧绑定已变化或待核验，请重新打开绑定管理。');
  }
  async prepare(site: string, id: string, intent: 'interactive' | 'single' | 'automatic' = 'interactive') {
    this.valid(site, id);
    await this.assertExpected(site, id);
    if (this.current) {
      if (this.current.site !== site || this.current.projectId !== id) throw stale();
      await this.verify(site, id);
      this.planned = { ...this.current };
      return [] as BindingInfo[];
    }
    const all = await listBindings(this.home);
    const conflicts = bindingConflicts(all, this.root, site, id);
    if (intent === 'automatic' && (conflicts.length || !all.some((r) =>
      r.kind === 'browser' && r.root === this.root && r.site === site && r.projectId === id)))
      throw stale();
    if (conflicts.some((r) => r.pending)) {
      await v.window.showWarningMessage('旧绑定存在待核验记录，请先回到原目录核对。', {
        modal: true, detail: describe(this.root, site, id, conflicts),
      });
      throw Error('旧绑定待核验，无法解除。请按提示打开原目录及备份记录。');
    }
    if (conflicts.length) {
      if (intent !== 'interactive')
        throw Error('此项目已有其他同步绑定，单文件连接不会解除现有配对。请在「管理绑定」中核对，或选择整个项目进行换绑。');
      const confirm = '解除旧绑定并继续';
      if ((await v.window.showWarningMessage('发现已有同步绑定，是否迁移到当前目录？', {
        modal: true, detail: describe(this.root, site, id, conflicts) +
          '\n确认新项目配对后才会解除旧绑定。单文件连接不会解除绑定。',
      }, confirm)) !== confirm) return undefined;
      this.valid(site, id);
    }
    if (this.switching) {
      await markBrowserSwitch(this.home, this.root, site, id);
      this.valid(site, id);
      this.switching = false;
    }
    this.planned = { site, projectId: id, revision: await browserRevision(this.home, this.root, site, id),
      resetId: await browserResetId(this.home, this.root, site, id), gitReset: await gitResetId(this.home, this.root) };
    if (intent === 'automatic' && !this.planned.revision) throw stale();
    return conflicts;
  }
  async finalize<T>(site: string, id: string, expected: BindingInfo[], save?: () => Promise<T>,
    undoSave?: (saved: T) => Promise<void>, consumeReset = false): Promise<T | undefined> {
    this.valid(site, id);
    const planned = this.planned;
    if (!planned || planned.site !== site || planned.projectId !== id) throw stale();
    const project = projectGuardDir(this.home, site, id);
    return withBindingIndex(this.home, () => withLock(project, () => withBindingRoots(this.home, [this.root, ...expected.map((r) => r.root)], async () => {
      this.valid(site, id);
      const all = await listBindings(this.home);
      if (fingerprint(bindingConflicts(all, this.root, site, id)) !== fingerprint(expected) ||
          await browserRevision(this.home, this.root, site, id) !== planned.revision ||
          await browserResetId(this.home, this.root, site, id) !== planned.resetId || expected.some((r) => r.pending))
        throw stale();
      return withReleaseBindingLocks(this.home, expected, async () => {
        const rollback: (() => Promise<void>)[] = [];
        let result: T | undefined;
        let saved = false;
        try {
          for (const record of expected) {
            this.valid(site, id);
            rollback.push(await releaseBindingPrelocked(this.home, record));
          }
          this.valid(site, id);
          if (save) { result = await save(); saved = true; }
          if (save) {
            const records = await listBindings(this.home);
            const own = records.find((r) => r.kind === 'browser' && r.site === site && r.projectId === id &&
              sameRoot(r.root, this.root));
            if (own) assertNoNestedPairConflicts(records, this.root, own.pairs, { kind: 'browser', site, projectId: id });
          }
          const revision = await browserRevision(this.home, this.root, site, id);
          this.valid(site, id);
          if (save && (!planned.revision || consumeReset) && planned.gitReset &&
              await gitResetId(this.home, this.root) === planned.gitReset)
            await consumeGitResetId(this.home, this.root, planned.gitReset).catch(() => undefined);
          this.current = { site, projectId: id, revision, resetId: planned.resetId, gitReset: '' };
          this.planned = undefined;
          this.expected = undefined;
          return result;
        } catch (error) {
          let failed = false;
          if (saved && result !== undefined) {
            try { if (undoSave) await undoSave(result); else failed = true; } catch { failed = true; }
          }
          for (const restore of rollback.reverse()) {
            try { await restore(); } catch { failed = true; }
          }
          if (failed) throw Error('换绑未完成，部分记录无法自动恢复。正文和备份保留，请在「管理绑定」中核对。');
          throw error;
        }
      });
    })));
  }
  async verify(site: string, id: string, local?: string, remote?: {path:string;documentId:string}) {
    this.valid(site, id);
    const current = this.current;
    if (!current || current.site !== site || current.projectId !== id ||
        await browserRevision(this.home, this.root, site, id) !== current.revision ||
        await browserResetId(this.home, this.root, site, id) !== current.resetId) throw stale();
    const all = await listBindings(this.home);
    if (bindingConflicts(all, this.root, site, id).length) throw stale();
    const own = all.find((r) => r.kind === 'browser' && r.site === site && r.projectId === id && sameRoot(r.root, this.root));
    assertNoNestedPairConflicts(all, this.root, local ? [{ local }] : own?.pairs ?? [],
      { kind: 'browser', site, projectId: id });
    if (this.projectSession && own && local && remote && !own.pairs.some((p) => p.local === local && p.path === remote.path && p.documentId === remote.documentId))
      throw Error('该文件不在已保存的项目配对中，请先在文件配对管理中调整。');
  }
  async activate(site: string, id: string) {
    this.valid(site, id);
    const planned = this.planned;
    await withLock(browserDir(this.home, this.root), async () => {
      this.valid(site, id);
      if (!planned || planned.site !== site || planned.projectId !== id ||
          await browserRevision(this.home, this.root, site, id) !== planned.revision ||
          await browserResetId(this.home, this.root, site, id) !== planned.resetId ||
          bindingConflicts(await listBindings(this.home), this.root, site, id).length) throw stale();
      if (!this.projectSession && !planned.revision && planned.gitReset &&
          await gitResetId(this.home, this.root) === planned.gitReset)
        await consumeGitResetId(this.home, this.root, planned.gitReset).catch(() => undefined);
      this.current = planned;
      this.planned = undefined;
    });
  }
}

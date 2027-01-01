import { BrowserUI } from './browser/ui';
import * as v from 'vscode';
import { join, basename, sep } from 'node:path';
import { realpath, readFile } from 'node:fs/promises';
import { Engine, type Row, type Report, type Choice, type Review } from './engine';
import { type Binding, Store, setPairs, type Pair, bindingGeneration } from './store';
import {
  connect,
  chooseMappings,
  enterToken,
  gitFor,
  label,
  modes,
  risk,
  tokenKey,
  withProgress,
} from './wizard';
import { reviewPanel } from './review';
import { Schedule } from './schedule';
import { decode, localFiles, readLocal } from './local';
import { GitFailure } from './git';
import { Sidebar } from './sidebar';
import type { Location } from './locations';
import { compare } from './compare';
import { manageBindings } from './binding-ui';
import { assertNoNestedPairConflicts, inspectBindings, listBindings, withBindingIndex, type BindingInfo } from './bindings';
import { allowedSite, CLOUD } from '../../src/browser/protocol';
import { BackupManager, type BackupEntry, type BackupFile } from './backup-data';
import { openBackupManager } from './backup-ui';
import { confirmSwitch } from './switch';
import { assetSession } from './assets/session';
import { gitAssetRemote } from './assets/git-remote';
import { browserAssetRemote } from './browser/asset-remote';
import { openTransferPanel } from './assets/panel';
import { AssetManager } from './assets/manager';
import { UncertainWrite, type AssetSession } from './assets/types';
import { resolveSyncFolder, selectSyncFolder } from './sync-folder';

const command = (name: string) => 'overleafSync.' + name;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const key = 'overleafSync.binding';
const generationKey = 'overleafSync.bindingGeneration';
const folderKey = 'overleafSync.syncFolder';
class StaleBindingError extends Error {}

/** A historical file may only be applied to its original active pair. */
export function backupGitPair(entry: BackupEntry, index: number, binding: Binding, root: string): { pair: Pair; file: BackupFile } {
  const file = entry.files[index];
  if (entry.kind !== 'git' || !file || entry.project !== binding.project ||
      !entry.root || entry.root !== binding.root || binding.root !== root)
    throw Error('请先连接备份所属项目和本地目录。');
  const pair = binding.pairs.find((item) => item.id === file.pairId && item.local === file.local && item.cloud === file.remote);
  if (!pair || pair.shelved) throw Error('原文件配对已变化，请确认并恢复配对后重试。');
  return { pair, file };
}

/** Confirm a whole-file decision and retain the original review fingerprint. */
export async function chooseGitVersion(
  pair: Pair,
  review: Review,
  direction: 'push' | 'pull',
  check: () => Promise<void>,
  apply: (choice: Choice) => Promise<void>,
) {
  if (direction !== 'push' && direction !== 'pull') throw Error('请选择要保留的版本。');
  await check();
  const push = direction === 'push';
  const text = push ? review.local : review.remote;
  const confirm = push ? '保留本地并推送' : '保留网页并接收';
  if ((await v.window.showWarningMessage(
    push ? '将本地版本写入网页？' : '将网页版本写入本地？',
    { modal: true, detail: [
      '本地文件：' + pair.local,
      '网页文件：' + pair.cloud,
      push ? '网页文件的整份正文将被本地版本覆盖。Git 推送可能使批注和修订错位或丢失。'
        : '本地文件的整份正文将被网页版本覆盖。',
      ...(!text ? ['所选版本为空，目标文件的正文将被清空。'] : []),
      '写入前会复核双方版本并保留备份，已有合并草稿会保留。',
    ].join('\n') },
    confirm,
  )) !== confirm) return false;
  await check();
  await apply({ id: review.id, fingerprint: review.fingerprint, text });
  return true;
}
async function showText(title: string, text: string) {
  const doc = await v.workspace.openTextDocument({ language: 'plaintext', content: text });
  await v.window.showTextDocument(doc, { preview: true });
  v.window.setStatusBarMessage(title, 3000);
}
export async function activate(context: v.ExtensionContext) {
  const sidebar = new Sidebar(context, navigate);
  const bar = v.window.createStatusBarItem(v.StatusBarAlignment.Left, 5);
  bar.command = command('sync');
  context.subscriptions.push(bar, v.commands.registerCommand(command('openReview'), navigate));
  const home = context.globalStorageUri.fsPath;
  const backups = new BackupManager(home);
  void backups.cleanupAuto().catch((error) => {
    void v.window.showWarningMessage('备份自动清理未完成：' + message(error));
  });
  let root = '',
    workspaceRoot = '',
    folderRelative = '',
    folderInvalid = false,
    folderChanging = false,
    active = true,
    schedule: Schedule | undefined,
    store: Store | undefined;
  let pauseRequested = false,
    inFlight: Promise<Report> | undefined;
  let sessionGeneration: string | undefined;
  function display(state: string, description?: string, inspectedAt?: number) {
    sidebar.state = state;
    sidebar.detail = description;
    sidebar.inspectedAt = inspectedAt;
    sidebar.refresh();
    if (sidebar.b) {
      const count = sidebar.conflictCount();
      const conflict = count > 0 && !sidebar.b.paused && !/同步中|离线|被拒|复核|授权|失败|限流/.test(state);
      bar.text = conflict ? '$(warning) Overleaf · ' + count + ' 处冲突' : '$(sync) Overleaf · ' + state;
      bar.color = conflict ? new v.ThemeColor('list.errorForeground') : undefined;
      const first = sidebar.b.pairs.find(
        (p) => !p.shelved && sidebar.snapshot(p.id)?.status.includes('冲突'),
      );
      bar.command =
        conflict && first
          ? { command: command('openReview'), title: '查看冲突', arguments: [first.id] }
          : command('sync');
      bar.tooltip = conflict ? '点击查看冲突' : (description ?? '点击立即同步');
      bar.show();
    } else {
      bar.hide();
    }
  }
  display('未连接');
  const browser = new BrowserUI(home, context.extensionUri, (model, detail) => {
    sidebar.browser = model;
    if (model && !model.passive) {
      sidebar.refresh();
      bar.text = '$(browser) ' + model.source + ' · ' + model.state;
      bar.tooltip = model.detail;
      bar.command = command('browserCheck');
      bar.show();
    } else if (!store && !folderInvalid) display(detail ? '浏览器已断开' : '未连接', detail);
    else sidebar.refresh();
  }, context.secrets, () => workspaceRoot, async () => {
    if (folderChanging) throw Error('正在选择同步文件夹，请稍后重试。');
    await validateFolder();
    if (folderChanging) throw Error('正在选择同步文件夹，请稍后重试。');
  }, () => refreshBrowser());
  context.subscriptions.push(browser);
  let gitConnecting = false;
  let transferOpen = false;
  let automaticHolds = 0;
  let automaticTimer: ReturnType<typeof setTimeout> | undefined;
  let automaticRefreshing = false;
  let refreshRequested = false;
  function refreshBrowser(delay = 0) {
    if (!active || !workspaceRoot) return;
    if (automaticRefreshing) {
      refreshRequested = true;
      return;
    }
    if (automaticTimer) clearTimeout(automaticTimer);
    automaticTimer = setTimeout(async () => {
      automaticTimer = undefined;
      automaticRefreshing = true;
      const selected = root;
      const allowed = () => active && selected === root && !folderInvalid && !folderChanging &&
        !automaticHolds && !gitConnecting && !transferOpen && !store && !context.workspaceState.get(key);
      let retry = false;
      try {
        if (selected && allowed()) retry = await browser.refreshAutomatic(selected, allowed);
      } catch {
        // Invalid records or an unavailable listener cannot authorize a
        // session. Manual connect remains available in the sidebar.
        browser.stopWaiting();
        retry = true;
      } finally {
        automaticRefreshing = false;
        if (refreshRequested) {
          refreshRequested = false;
          refreshBrowser();
        } else if (retry && allowed()) {
          // Another window can change an on-disk binding. Refresh infrequently
          // and always validate it again before accepting a browser.
          refreshBrowser(60_000);
        }
      }
    }, delay);
    automaticTimer.unref();
  }
  async function validateFolder() {
    if (!workspaceRoot) throw Error('请在桌面 VS Code 中打开一个可信的本地文件夹。');
    if (folderInvalid) throw Error('同步文件夹不可用，请重新选择。');
    try {
      const selected = await resolveSyncFolder(workspaceRoot, folderRelative || undefined);
      if (!root || selected.root !== root || selected.relative !== folderRelative) throw Error('同步文件夹已变化。');
      return selected;
    } catch {
      if (!folderInvalid) {
        folderInvalid = true;
        sidebar.folder = { relative: folderRelative, invalid: true };
        schedule?.dispose();
        browser.closeSession();
        display('同步文件夹不可用', '请选择原文件夹或重新选择同步文件夹。原绑定和备份保留。');
      }
      throw Error('同步文件夹不可用，请重新选择。');
    }
  }
  function ready() {
    if (!store) throw new Error('请先连接 Overleaf。');
    return store;
  }
  const normalized = (file: string) => file.normalize('NFC').toLowerCase();
  async function invalidate(s: Store, reason = '该项目已在其他窗口换绑或解除。') {
    if (store && store !== s) return;
    if (store === s) {
      store = undefined;
      schedule?.dispose();
      schedule = undefined;
      sidebar.b = undefined;
      sidebar.rows = [];
      sessionGeneration = undefined;
    }
    if (context.workspaceState.get<string>(key) === s.id) {
      await context.workspaceState.update(key, undefined);
      await context.workspaceState.update(generationKey, undefined);
    }
    display('绑定已变化', reason + '此窗口已停止定时同步，可重新连接。');
    if (active) void v.window.showWarningMessage(reason + '此窗口已停止同步，可以重新连接。');
  }
  async function current(s: Store) {
    await validateFolder();
    const b = await s.config();
    if (!b || b.root !== root || (store === s && sessionGeneration !== undefined &&
      bindingGeneration(b) !== sessionGeneration)) {
      await invalidate(s);
      throw new StaleBindingError('本地目录与项目绑定不一致。');
    }
    return b;
  }
  async function engine(s: Store) {
    const versions = new Map<string, number>();
    const changed = (file: string) => {
      const path = normalized(file);
      return v.workspace.textDocuments.some((d) => {
        if (d.uri.scheme !== 'file' || normalized(d.uri.fsPath) !== path) return false;
        if (!versions.has(path)) versions.set(path, d.version);
        return d.isDirty || versions.get(path) !== d.version;
      });
    };
    return new Engine(s, gitFor(s, await context.secrets.get(tokenKey(s.id))), changed, root,
      store === s ? sessionGeneration : undefined);
  }
  async function transferSession(): Promise<AssetSession> {
    if (gitConnecting) throw Error('项目连接尚未完成，请稍后重试。');
    if (browser.active) {
      const connection = browser.assetProject();
      const raw = browserAssetRemote(connection.link, connection.identity.projectId);
      const remote = {
        list: () => connection.perform(() => raw.list()),
        read: (path: string, version: string) => connection.perform(() => raw.read(path, version)),
        write: async (path: string, data: Buffer, expected: string | null) => {
          let submitted = false;
          try {
            await connection.perform(async () => { await raw.write(path, data, expected); submitted = true; });
          } catch (error) {
            if (submitted) throw new UncertainWrite('网页写入已提交，连接已变化，请先核验。');
            throw error;
          }
        },
      };
      return assetSession({ home, root, kind: 'browser', site: connection.identity.site,
        projectId: connection.identity.projectId, remote, verify: async () => {
          await validateFolder();
          await connection.verify();
        } });
    }
    const s = ready(), b = await current(s);
    const remote = gitAssetRemote(gitFor(s, await context.secrets.get(tokenKey(s.id))));
    return assetSession({ home, root, kind: 'git', site: CLOUD, projectId: b.project, remote, gitDir: s.dir,
      verify: async () => {
        if (!active || store !== s || browser.active) throw Error('项目连接已变化，请重新连接。');
        const now = await current(s);
        if (now.pending) throw Error('Git 同步待核验，请先核对。');
      } });
  }
  const update = async (fn: (b: Binding) => void) => {
    const s = ready();
    await s.withLock(async () => {
      const b = await current(s);
      fn(b);
      await s.save(b);
      sidebar.b = b;
    });
    display(sidebar.b!.paused ? '已暂停' : '设置已更新');
    await schedule?.arm();
  };
  function report(r: Report, b: Binding) {
    sidebar.b = b;
    sidebar.rows = r.rows;
    const open = r.rows.filter((row) => !/^已(同步|一致|搁置)/.test(row.status)).length;
    const shelved = b.pairs.filter((p) => p.shelved).length;
    const urgent = r.rows.find((row) => /冲突|审阅|待推送|首次待对齐/.test(row.status));
    const state = b.paused
      ? '已暂停'
      : open
        ? (r.count ? '部分完成 · ' : '') + (urgent?.status ?? open + ' 对待处理')
        : shelved
          ? '已核验 · ' + shelved + ' 对搁置'
          : b.pairs.length
            ? '已核验'
            : '未配对';
    display(
      state,
      '上次检查 ' +
        new Date().toLocaleTimeString() +
        ' · 更新 ' +
        r.count +
        ' 对' +
        (open ? ' · ' + open + ' 对待处理' : '') +
        ' · 下次 ' +
        new Date(Date.now() + b.minutes * 60000).toLocaleTimeString(),
    );
  }
  function showError(e: unknown) {
    const b = sidebar.b;
    const state = b?.paused
      ? '已暂停'
      : b?.needsAuth
        ? '需授权'
        : e instanceof GitFailure
          ? { offline: '离线', limited: '请求限流', auth: '需授权', rejected: '推送被拒', other: '连接失败' }[
              e.kind
            ]
          : '待复核';
    const next =
      b?.nextAttempt && !b.paused && !b.needsAuth
        ? ' · 下次 ' + new Date(b.nextAttempt).toLocaleTimeString()
        : '';
    display(state, message(e) + next);
  }
  async function perform(s: Store, choice?: Choice) {
    if ((await current(s)).paused) throw new Error('项目已暂停，请在设置中恢复。');
    display('同步中…');
    try {
      const e = await engine(s),
        r = await e.synchronize({ choice, active: () =>
          active && !pauseRequested && !folderInvalid && !folderChanging && store === s });
      const b = await current(s);
      report(r, b);
      if (choice && !r.rows.some((x) => x.pair.id === choice.id && /^已(同步|一致)/.test(x.status)))
        throw new Error('版本已变化，请重新检查，草稿保留。');
      return r;
    } catch (e) {
      if (store === s) {
        sidebar.b = await current(s).catch(() => sidebar.b);
        if (store === s) showError(e);
      }
      throw e;
    }
  }
  async function sync(s: Store, choice?: Choice) {
    if (folderChanging) throw new Error('正在选择同步文件夹，请稍后重试。');
    if (pauseRequested) throw new Error('正在暂停同步。');
    if (inFlight) {
      if (choice) throw new Error('同步进行中，请稍后再应用。草稿已保留。');
      return inFlight;
    }
    inFlight = perform(s, choice);
    try {
      return await inFlight;
    } finally {
      inFlight = undefined;
    }
  }
  async function pause(requireClean = false) {
    pauseRequested = true;
    try {
      if (inFlight) await inFlight.catch(() => undefined);
      await update((x) => {
        if (requireClean && x.pending)
          throw Error('当前 Git 项目存在未决记录，请先重新检查并核验，再断开。');
        x.paused = true;
      });
    } finally {
      pauseRequested = false;
    }
  }
  async function start(id: string, expected: string) {
    schedule?.dispose();
    const s = new Store(home, id);
    const b = await s.config();
    if (!b || b.root !== root || bindingGeneration(b) !== expected) {
      await invalidate(s);
      throw new StaleBindingError('项目绑定已变化，请重新连接。');
    }
    sessionGeneration = bindingGeneration(b);
    sidebar.b = b;
    store = s;
    sidebar.rows = [];
    display(sidebar.b.paused ? '已暂停' : sidebar.b.needsAuth ? '需授权' : '待检查');
    schedule = new Schedule(
      () => current(s),
      async () => {
        await sync(s);
      },
      (e) => { if (store === s) showError(e); },
    );
    context.subscriptions.push(schedule);
    await schedule.arm();
  }
  async function startNewBinding(b: Binding) {
    await start(b.project, bindingGeneration(b));
    await context.workspaceState.update(generationKey, bindingGeneration(b));
    await context.workspaceState.update(key, b.project);
  }
  const openReview = async (p: Pair, row: Row, initial?: string, at?: Location) => {
    if (!row.review) throw new Error(row.status);
    const s = ready();
    const review = { ...row.review };
    if (initial !== undefined) review.target = initial;
    return reviewPanel(
      context.extensionUri,
      s.dir,
      label(p),
      review,
      async (c) => {
        if (store !== s) throw new Error('已切换项目，请重新打开审阅。');
        await withProgress('核验并应用合并稿', () => sync(s, c));
        await schedule?.arm();
      },
      initial !== undefined,
      at,
      row.status.includes('冲突'),
      { local: p.local, remote: p.cloud },
    );
  };
  context.subscriptions.push(v.commands.registerCommand(command('backups'), async () => {
    try {
      await openBackupManager(context, {
        current: { root, project: sidebar.b?.project ?? browser.bindingIdentity?.projectId },
        restoreAsset: async (entry, bytes) => {
          const session = await transferSession();
          if (session.kind !== entry.kind || session.site !== entry.site ||
              session.projectId !== entry.projectId || session.root !== entry.root)
            throw Error('请先连接备份所属项目和本地目录。');
          const manager = new AssetManager(session);
          const preview = await manager.previewRestore({
            direction: entry.direction, local: entry.local, remote: entry.remote, bytes,
          });
          const action = '恢复备份';
          if ((await v.window.showWarningMessage('将备份恢复到原位置？', {
            modal: true,
            detail: ['备份时间 ' + new Date(entry.time).toLocaleString(),
              entry.direction === 'upload' ? '网页文件 ' + preview.target : '本地文件 ' + preview.target,
              '恢复会替换目标文件，请确认需要保留的内容已另存。'].join('\n'),
          }, action)) !== action) return;
          await manager.restore(preview);
          void v.window.showInformationMessage('备份已恢复，并已核对文件内容。');
        },
        restore: async (entry, index, source) => {
          const fresh = await backups.get(entry.key);
          if (fresh.revision !== entry.revision || fresh.kind !== entry.kind)
            throw Error('备份已变化，请重新打开。');
          if (fresh.kind === 'browser') {
            if (index !== 0) throw Error('备份文件序号无效。');
            const job = await backups.getBrowserBackup(fresh.key);
            const checked = await backups.get(fresh.key);
            if (checked.revision !== fresh.revision) throw Error('备份已变化，请重新打开。');
            return browser.restoreBackup(job, source);
          }
          const s = ready(), b = await current(s), { pair: p, file } = backupGitPair(fresh, index, b, root);
          const row = (await inspect(s)).rows.find((item) => item.pair.id === p.id);
          if (!row?.review) throw Error(row?.status ?? '无法读取当前两端文件。');
          const raw = source === 'local' ? file.beforeLocal : source === 'remote' ? file.beforeRemote : file.target;
          await openReview(p, row, decode(Buffer.from(raw)).text);
        },
      });
    } catch (error) {
      void v.window.showErrorMessage('Overleaf · ' + message(error));
    }
  }));
  const openComparison = async (p: Pair, row: Row, at?: Location) => {
    if (!row.review) throw new Error(row.status);
    const s = ready();
    // Keep the preview snapshot in the extension host, not in the webview.
    const review = { ...row.review };
    const check = async (requireRunning = true) => {
      if (store !== s) throw Error('已切换项目，请重新比较。');
      const b = await current(s);
      if (requireRunning && b.paused) throw Error('项目已暂停，请先恢复同步。');
      const pair = b.pairs.find((item) => item.id === p.id);
      if (!pair || pair.shelved || pair.local !== p.local || pair.cloud !== p.cloud)
        throw Error('文件配对已变化，请重新比较。');
    };
    await compare(context.extensionUri, {
      localPath: p.local, remotePath: p.cloud,
      local: review.local, remote: review.remote,
      source: 'Overleaf Git', status: row.status, decide: true, at,
    }, {
      apply: (direction) => chooseGitVersion(p, review, direction, check, async (choice) => {
        await withProgress('核验并应用所选版本', () => sync(s, choice));
        // A scheduling error must not present a completed write as a retryable write.
        await schedule?.arm().catch((error) => showError(error));
      }),
      merge: async () => {
        await check(false);
        return openReview(p, row, undefined, at);
      },
    });
  };
  async function readDifferences(s: Store) {
    await validateFolder();
    return withProgress('读取最新差异', async () => (await engine(s)).run({ inspect: true }));
  }
  async function inspect(s: Store) {
    const result = await readDifferences(s);
    sidebar.rows = result.rows;
    sidebar.refresh();
    return result;
  }
  let gitChecking = false;
  async function checkGitDifferences(s: Store) {
    const idle = () => active && store === s && !folderChanging && !folderInvalid &&
      !gitConnecting && !transferOpen && !pauseRequested && !inFlight;
    if (!idle() || gitChecking) throw Error('请等待当前操作结束，再检查差异。');

    gitChecking = true;
    try {
      const before = await s.config();
      if (!idle() || !before || before.root !== root || bindingGeneration(before) !== sessionGeneration)
        throw Error('项目状态已变化，请重新检查。');
      sidebar.b = before;
      sidebar.rows = [];
      display('正在检查差异…');
      await v.commands.executeCommand('overleafSync.files.focus');
      if (!idle()) throw Error('项目状态已变化，请重新检查。');
      if (before.pending) throw Error('上次同步尚待核对，请查看原项目的待核验记录和写前备份。');

      const result = await readDifferences(s);
      const after = await s.config();
      if (!idle() || JSON.stringify(after) !== JSON.stringify(before))
        throw Error('项目状态已变化，请重新检查。');
      sidebar.rows = result.rows;
      const compared = result.rows.flatMap((row) => row.review ? [row.review] : []);
      const changed = compared.filter((review) => review.local !== review.remote).length;
      const unchecked = result.rows.length - compared.length;
      const summary = [
        changed ? changed + ' 对有差异' : compared.length ? '已比较文件一致' : '',
        unchecked ? unchecked + ' 对未比较' : '',
      ].filter(Boolean).join(' · ');
      display((summary || '尚未配对') + (before.paused ? ' · 已暂停' : ''), undefined, Date.now());
    } catch (error) {
      if (idle() && sidebar.state === '正在检查差异…') display('检查失败', message(error));
      throw error;
    } finally {
      gitChecking = false;
    }
  }
  async function navigate(id: string, at?: Location) {
    try {
      const s = ready(),
        b = await current(s),
        p = b.pairs.find((x) => x.id === id);
      if (!p || p.shelved) return;
      if (inFlight) await inFlight;
      // Jump immediately to the checked snapshot. The engine always checks
      // both inputs again before accepting any applied result.
      const cached = sidebar.snapshot(id);
      const dirty = v.workspace.textDocuments.some(
        (d) => d.isDirty && normalized(d.uri.fsPath) === normalized(join(root, p.local)),
      );
      const local = cached && !dirty ? await readLocal(root, p.local).catch(() => undefined) : undefined;
      const row =
        cached && local && local.text === cached.review?.local
          ? cached
          : (await inspect(s)).rows.find((x) => x.pair.id === id);
      if (store === s && row) await openComparison(p, row, at);
    } catch (e) {
      void v.window.showErrorMessage('Overleaf · ' + message(e));
    }
  }
  const holdsAutomatic = new Set([
    'connect', 'browserConnect', 'browserProject', 'selectFolder', 'bindings', 'restart',
    'browserDisconnect', 'transfer',
  ]);
  const register = (name: string, fn: (arg?: string) => Promise<unknown>) => {
    context.subscriptions.push(
      v.commands.registerCommand(command(name), async (arg?: string) => {
        const hold = holdsAutomatic.has(name);
        if (hold) {
          automaticHolds++;
          browser.stopWaiting();
        }
        try {
          if (name === 'selectFolder' && workspaceRoot) return await fn();
          if (folderChanging) throw Error('正在选择同步文件夹，请稍后重试。');
          if (!root && !workspaceRoot) {
            const action = await v.window.showInformationMessage(
              '请在桌面 VS Code 中打开一个可信的本地论文文件夹。',
              '打开文件夹',
            );
            if (action) await v.commands.executeCommand('workbench.action.files.openFolder');
            return;
          }
          await validateFolder();
          return await fn(typeof arg === 'string' ? arg : undefined);
        } catch (e) {
          if (e instanceof StaleBindingError) return;
          void v.window.showErrorMessage('Overleaf · ' + message(e));
        } finally {
          if (hold && --automaticHolds === 0) refreshBrowser();
        }
      }),
    );
  };
  async function pendingRecords() {
    const { bindings, problems } = await inspectBindings(home);
    if (problems.length) throw Error('部分绑定或待核验记录无法读取，请先在管理绑定中检查。');
    return bindings.filter((item) => item.pendingSummary);
  }
  register('selectFolder', async () => {
    if (folderChanging) throw Error('正在选择同步文件夹，请稍后重试。');
    if (gitConnecting || browser.working || inFlight || transferOpen)
      throw Error('当前操作尚未完成，请稍后再更换同步文件夹。');
    folderChanging = true;
    try {
      const chosen = await v.window.showOpenDialog({
        title: '选择同步文件夹', canSelectFiles: false, canSelectFolders: true,
        canSelectMany: false, openLabel: '选择文件夹', defaultUri: v.Uri.file(workspaceRoot),
      });
      if (!chosen?.length) return;
      if (chosen.length !== 1 || chosen[0]!.scheme !== 'file') throw Error('请选择工作区内的本地文件夹。');
      const selected = await selectSyncFolder(workspaceRoot, chosen[0]!.fsPath);
      if (!folderInvalid && selected.root === root) return;
      const previousRoot = root || (typeof folderRelative === 'string'
        ? join(workspaceRoot, ...folderRelative.split('/')) : '');
      const activeStore = store, savedId = context.workspaceState.get<string>(key);
      const oldStore = activeStore ?? (savedId ? new Store(home, savedId) : undefined);
      const previous = await oldStore?.config();
      const wasBrowser = browser.active;
      const expected = activeStore ? sessionGeneration : context.workspaceState.get<string>(generationKey) ?? 'legacy';
      // A different window may have removed or rebound this project while the
      // saved directory was missing. The old session cannot own that binding.
      const staleOld = !!oldStore && (!previous || previous.root !== previousRoot ||
        (expected !== undefined && bindingGeneration(previous) !== expected));
      const unchanged = () => !gitConnecting && !browser.working && !inFlight && !transferOpen &&
        store === activeStore && context.workspaceState.get<string>(key) === savedId && browser.active === wasBrowser;
      if (!unchanged()) throw Error('当前连接正在变化，请稍后重试。');
      const records = await pendingRecords();
      const pending = records.filter((item) => item.root === previousRoot);
      if (pending.length > 1) throw Error('当前目录有多个待核验操作，请先在管理绑定中检查。');
      if (pending.length) {
        if (!(await confirmSwitch(home, pending[0]!, unchanged, undefined,
          '接下来将更换同步文件夹。'))) return;
      } else if ((oldStore && !staleOld) || wasBrowser) {
        if ((await v.window.showWarningMessage('更换同步文件夹并断开当前连接？', {
          modal: true,
          detail: '原文件、配对和备份会保留。请在新目录重新连接项目并先检查差异。',
        }, '断开并切换')) !== '断开并切换') return;
      }
      if (!unchanged()) throw Error('当前连接正在变化，请稍后重试。');
      const fresh = await selectSyncFolder(workspaceRoot, chosen[0]!.fsPath);
      if (fresh.root !== selected.root || fresh.relative !== selected.relative)
        throw Error('所选文件夹已变化，请重新选择。');
      if ((await pendingRecords()).some((item) => item.root === previousRoot))
        throw Error('原目录存在待核验操作，请先核验或归档。');
      if (!unchanged()) throw Error('当前连接正在变化，请稍后重试。');
      if (oldStore && !staleOld && !pending.length) {
        // Pause the original binding even when its folder became unavailable.
        await oldStore.withLock(async () => {
          const b = await oldStore.config();
          if (!b || JSON.stringify(b) !== JSON.stringify(previous) || b.pending)
            throw Error('原绑定已变化或有待核验操作，请先检查。');
          await oldStore.save({ ...b, paused: true });
        });
      }
      schedule?.dispose();
      if (wasBrowser) browser.closeSession();
      // clearGitSession clears only this workspace's pointers. In particular,
      // it never modifies a missing, rebound, or newer-generation Git record.
      if (oldStore) await clearGitSession();
      await context.workspaceState.update(folderKey, selected.relative || undefined);
      root = selected.root;
      folderRelative = selected.relative;
      folderInvalid = false;
      sidebar.folder = { relative: folderRelative };
      display('未连接', '同步文件夹已选择，请连接项目。');
    } finally {
      folderChanging = false;
    }
  });
  function rejectOtherPending(records: BindingInfo[], kind: BindingInfo['kind'], site: string, projectId: string) {
    if (records.some((item) =>
      (item.root === root || (item.site === site && item.projectId === projectId)) &&
      !(item.kind === kind && item.root === root && item.site === site && item.projectId === projectId)))
      throw Error('当前目录或项目还有其他待核验操作，请先核对相应项目和备份。');
  }
  async function clearGitSession() {
    schedule?.dispose();
    schedule = undefined;
    store = undefined;
    sessionGeneration = undefined;
    await context.workspaceState.update(key, undefined);
    await context.workspaceState.update(generationKey, undefined);
    sidebar.b = undefined;
    sidebar.rows = [];
    display('未连接');
    refreshBrowser();
  }
  async function disconnectGitFor(action: string): Promise<false | { target?: string; switching: boolean }> {
    if (gitConnecting) throw Error('Git 连接正在建立，请完成或取消后再继续。');
    if (browser.active) throw Error('请先断开当前浏览器连接。');
    const saved = context.workspaceState.get<string>(key);
    if (!store && saved) {
      const s = new Store(home, saved);
      try { await current(s); } catch (e) { if (!(e instanceof StaleBindingError)) throw e; }
      if (!context.workspaceState.get(key)) return { switching: false };
      throw Error('当前 Git 绑定尚未恢复。请等待恢复完成或重新打开工作区。');
    }
    if (!store) {
      const records = await pendingRecords();
      const sources = records.filter((item) => item.kind === 'git' && item.root === root);
      if (!sources.length) return { switching: false };
      const source = sources[0]!;
      rejectOtherPending(records, source.kind, source.site, source.projectId);
      if (!(await confirmSwitch(home, source, () =>
        !store && !browser.active && !gitConnecting && !context.workspaceState.get(key)))) return false;
      return { target: source.projectId, switching: true };
    }
    const s = store;
    let b: Binding;
    try { b = await current(s); }
    catch (error) {
      if (error instanceof StaleBindingError) return { switching: false };
      throw error;
    }
    if (inFlight) throw Error('当前 Git 项目正在同步，请等待结束后再切换。');
    const records = await pendingRecords();
    rejectOtherPending(records, 'git', CLOUD, b.project);
    if (b.pending) {
      const source = records.find((item) => item.kind === 'git' && item.root === root && item.projectId === b.project);
      if (!source) throw Error('无法读取当前项目的待核验记录，请先检查绑定与备份。');
      if (!(await confirmSwitch(home, source, () => store === s && !inFlight && !browser.active,
        async () => { await v.commands.executeCommand(command('backups')); }))) return false;
    } else {
      const label = '暂停 Git 并继续';
      if ((await v.window.showWarningMessage(
        '当前窗口已连接 Overleaf Git。' + action + '前需要先暂停并断开该会话。',
        { modal: true, detail: [
          '站点 ' + CLOUD + ' · 项目 ' + b.project,
          '当前目录 ' + b.root + ' · ' + modes[b.mode] + ' · ' + b.pairs.length + ' 对',
          '此操作会暂停 Git 定时同步并保留绑定、正文和备份。浏览器连接先检查差异。',
        ].join('\n') }, label,
      )) !== label) return false;
      if (store !== s || inFlight) throw Error('当前连接或同步状态已变化，请重试。');
      rejectOtherPending(await pendingRecords(), 'git', CLOUD, b.project);
      if (store !== s || inFlight || browser.active) throw Error('当前连接或同步状态已变化，请重试。');
      await pause(true);
    }
    if (store !== s || browser.active) throw Error('当前连接已变化，请重新检查。');
    await clearGitSession();
    return { target: b.pending ? b.project : undefined, switching: true };
  }
  async function connectBrowser(project: boolean) {
    const result = await disconnectGitFor('浏览器连接');
    if (!result) return;
    return browser.connect(root, project, {
      only: result.target ? { site: CLOUD, projectId: result.target } : undefined,
      forcePreview: result.switching,
    });
  }
  register('browserConnect', () => connectBrowser(false));
  register('browserProject', () => connectBrowser(true));
  register('transfer', async () => {
    if (transferOpen) throw Error('文件传输页已打开，请先完成或关闭。');
    if (browser.active && sidebar.browser?.connected && !sidebar.browser.project) {
      if (browser.working) throw Error('浏览器项目正在操作，请稍后重试。');
      const identity = browser.bindingIdentity;
      if (!identity) throw Error('请先检查当前网页项目，再切换到项目连接。');
      const action = '切换到项目连接';
      if ((await v.window.showWarningMessage('文件传输需要连接整个项目。', {
        modal: true,
        detail: '将断开当前单文件会话，重新配对同一项目。已有配对和备份会保留。',
      }, action)) !== action) return;
      const pending = await pendingRecords();
      if (pending.some((item) => item.root === root))
        throw Error('当前目录存在待核验操作，请先返回原连接核对。');
      const fresh = browser.bindingIdentity;
      if (!fresh || fresh.site !== identity.site || fresh.projectId !== identity.projectId)
        throw Error('浏览器连接已变化，请重新检查。');
      browser.closeSession();
      await browser.connect(root, true, { only: identity, forcePreview: true, forceProject: true });
      void v.window.showInformationMessage('完成 Chrome 项目连接后，请再次打开“文件传输”。');
      return;
    }
    transferOpen = true;
    try {
      await openTransferPanel(context, await transferSession());
    } finally {
      transferOpen = false;
    }
  });
  async function bindingManagement(currentOnly = false) {
    const existing = store ?? (context.workspaceState.get<string>(key)
      ? new Store(home, context.workspaceState.get<string>(key)!) : undefined);
    if (existing) {
      try { await current(existing); }
      catch (error) { if (!(error instanceof StaleBindingError)) throw error; }
    }
    const reconnect = async (binding: BindingInfo, restart = false) => {
      if (browser.active || store || gitConnecting || context.workspaceState.get(key))
        throw Error('已有活动连接，请先断开再重新连接。');
      if (restart && binding.root !== root) throw Error('请先打开绑定原来的本地目录。');
      if (binding.kind === 'browser') {
        if (!allowedSite(binding.site)) throw Error('此站点不受当前版本支持，可继续查看记录。');
        await browser.connect(root, true, restart
          ? { only: binding, forceProject: true }
          : { expected: binding });
        return;
      }
      gitConnecting = true;
      try {
        const b = await connect(context, home, root, restart ? undefined : binding,
          restart ? binding.projectId : undefined);
        if (b) {
          await startNewBinding(b);
        }
      } finally { gitConnecting = false; }
    };
    const transfer = !browser.active && !store && !gitConnecting && !context.workspaceState.get(key)
      ? (binding: BindingInfo) => reconnect(binding) : undefined;
    await manageBindings(home, root, async (released) => {
      if (released.kind === 'git' && root === released.root &&
          (store?.id === released.projectId || context.workspaceState.get<string>(key) === released.projectId))
        await invalidate(store ?? new Store(home, released.projectId), '当前 Git 绑定已解除。');
      const identity = browser.bindingIdentity;
      if (released.kind === 'browser' && identity &&
          released.root === identity.root && released.site === identity.site &&
          released.projectId === identity.projectId)
        browser.closeSession();
    }, transfer, async (target) => {
      if (gitConnecting) throw Error('Git 连接正在建立，请等待完成或取消后重试。');
      const identity = browser.bindingIdentity;
      if (target.kind === 'browser' && browser.working && (!identity ||
          (target.root === identity.root && target.site === identity.site &&
           target.projectId === identity.projectId)))
        throw Error('该浏览器项目正在操作，请等待结束后再解除。');
      if (target.kind === 'git' && store && store.id === target.projectId &&
          root === target.root && inFlight)
        throw Error('该 Git 项目正在同步，请等待结束后再解除。');
    }, { currentOnly, onRestart: (binding) => reconnect(binding, true) });
    if (store) {
      const s = store;
      await current(s).catch((e) => { if (!(e instanceof StaleBindingError)) throw e; });
    }
  }
  register('bindings', () => bindingManagement());
  register('restart', () => bindingManagement(true));
  register('browserMore', (local) => browser.settings(local));
  register('browserManage', () => browser.projectAction('manage'));
  register('browserMode', () => browser.projectAction('mode'));
  register('browserReview', (local) => browser.projectAction('review', local));
  register('browserBatch', () => browser.projectAction('batch'));
  register('browserSync', () => browser.projectAction('sync'));
  register('browserCheck', () => browser.check());
  register('browserPull', () => browser.write('pull'));
  register('browserPush', () => browser.write('push'));
  register('browserArchive', () => browser.write('archive'));
  register('browserBackups', () => browser.history());
  register('browserDisconnect', async (intent) => {
    if (browser.working) throw Error('当前操作尚未完成，请稍后重新连接。');
    if (intent !== 'reconnect') {
      if (browser.active && !sidebar.browser?.connected) return browser.closeSession();
      return browser.disconnect(root);
    }
    if (!browser.active) {
      if (await browser.resume(root)) return;
      return connectBrowser(true);
    }
    await browser.reconnect(root);
  });
  async function disconnectBrowserForGit(): Promise<string | undefined> {
    if (store || context.workspaceState.get(key))
      throw Error('当前工作区的连接状态已变化，请先核对并结束旧连接。');
    if (browser.working) throw Error('浏览器项目正在操作，请等待结束后再切换。');
    const identity = browser.bindingIdentity, failed = sidebar.browser;
    const unchanged = () => {
      if (!browser.active || store || context.workspaceState.get(key) || browser.working) return false;
      const current = browser.bindingIdentity;
      return identity
        ? current?.site === identity.site && current.projectId === identity.projectId && current.root === identity.root
        : !current && sidebar.browser === failed && !!failed?.connected &&
          failed.source === 'Overleaf 官网' && failed.state === '需重新检查';
    };
    if (!identity && !unchanged())
      throw Error('网页项目尚未识别。请先断开浏览器，再选择「Overleaf Git / ZIP → 连接现有项目」，按提示输入项目地址。');
    if (identity && identity.site !== CLOUD)
      throw Error('此项目位于第三方平台，Overleaf Git 仅支持官网项目。');
    const records = await pendingRecords();
    const candidates = records.filter((item) => item.kind === 'browser' && item.root === root && item.site === CLOUD);
    if (!identity && candidates.length !== 1)
      throw Error('无法确定要切换的项目。请先断开浏览器，再选择「Overleaf Git / ZIP → 连接现有项目」，按提示输入项目地址。');
    const projectId = identity?.projectId ?? candidates[0]!.projectId;
    rejectOtherPending(records, 'browser', CLOUD, projectId);
    const source = candidates.find((item) => item.projectId === projectId);
    if (source) {
      const review = identity ? async () => {
        const project = sidebar.browser?.project;
        const file = source.pendingSummary!.files[0];
        if (!project) return browser.check();
        if (project.rows.some((row) => row.local === file)) return browser.projectAction('review', file);
        void v.window.showInformationMessage('请在侧栏找到待核验文件 ' + file + '，重新检查配对。也可在「备份管理」查看写前备份。');
      } : undefined;
      const note = identity ? undefined : '网页项目身份尚未识别。以上项目和文件来自本目录的待核验记录，请核对后再决定。';
      if (!(await confirmSwitch(home, source, unchanged, review, note))) return;
    } else {
      const label = '断开并切换到 Git';
      if ((await v.window.showWarningMessage('从浏览器连接切换到 Overleaf Git？', {
        modal: true, detail: [
          '项目 ' + projectId + ' · 本地目录 ' + root,
          '浏览器文件配对、正文和备份会保留。Git 连接先检查两端差异。',
        ].join('\n'),
      }, label)) !== label) return;
      if (!unchanged()) throw Error('浏览器连接已变化，请重新检查。');
      const fresh = await pendingRecords();
      rejectOtherPending(fresh, 'browser', CLOUD, projectId);
      if (fresh.some((item) => item.kind === 'browser' && item.root === root &&
          item.site === CLOUD && item.projectId === projectId))
        throw Error('当前项目出现待核验操作，请重新选择切换。');
    }
    if (!unchanged()) throw Error('浏览器连接已变化，请重新检查。');
    browser.closeSession();
    return projectId;
  }
  register('connect', async () => {
    if (gitConnecting) throw Error('Git 连接正在建立，请完成或取消后再继续。');
    let switchProject: string | undefined;
    if (browser.active) {
      switchProject = await disconnectBrowserForGit();
      if (!switchProject) return;
    }
    if (store) {
      try { await current(store); }
      catch (error) { if (!(error instanceof StaleBindingError)) throw error; }
    }
    if (store) throw new Error('已连接项目。可以管理文件配对，或在设置中断开后改连。');
    gitConnecting = true;
    try {
      const b = await connect(context, home, root, undefined, undefined, switchProject);
      if (b) {
        await startNewBinding(b);
      }
    } finally {
      gitConnecting = false;
    }
  });
  register('sync', async () => {
    if (browser.active) return browser.trigger();
    ready();
    await schedule!.trigger();
  });
  register('check', async () => {
    if (gitConnecting || transferOpen) throw Error('请等待当前操作结束，再检查差异。');
    if (browser.active) return browser.check('inspect');
    if (store) return checkGitDifferences(store);
    if (sidebar.browser?.passive === 'waiting') throw Error('正在等待对应的 Chrome 项目页，请打开原项目。');
    if (sidebar.browser?.passive === 'paused') throw Error('浏览器连接已断开，请重新连接后检查差异。');
    throw Error('请先连接 Overleaf Git 或浏览器项目，再检查差异。');
  });
  register('manage', async () => {
    const s = ready(),
      b = await current(s);
    const git = gitFor(s, await context.secrets.get(tokenKey(s.id)));
    const snap = await withProgress('读取文件清单', () => s.withLock(() => git.fetch()));
    const selection = await chooseMappings(context.extensionUri, root, snap, b.pairs, b.project, b.types, true);
    if (!selection) return;
    const chosen = selection.pairs;
    if (store !== s) throw Error('已切换项目，请重新配对。');
    const removed = b.pairs.filter((p) => !chosen.some((x) => x.cloud === p.cloud && x.local === p.local));
    if (
      removed.length &&
      (await v.window.showWarningMessage(
        '解除或更改 ' + removed.length + ' 个配对？',
        { modal: true, detail: '两端文件保留，改配后需要重新核验。' },
        '确认',
      )) !== '确认'
    )
      return;
    const locals = await localFiles(root);
    if (chosen.some((p) => !locals.includes(p.local) &&
        !b.pairs.some((old) => old.local === p.local && old.cloud === p.cloud)))
      throw Error('本地文件清单已变化，请重新配对。');
    const latest = await withProgress('复核文件清单', () => s.withLock(() => git.fetch()));
    if (latest.head !== snap.head) throw Error('远端文件清单已变化，请重新配对。');
    if (store !== s) throw Error('已切换项目，请重新配对。');
    await withBindingIndex(home, async () => {
      await assertNoNestedPairConflicts(await listBindings(home), root,
        chosen.map((p) => ({ local: p.local, path: p.cloud, documentId: p.cloud })),
        { kind: 'git', site: CLOUD, projectId: b.project });
      await update((x) => {
        if (store !== s || JSON.stringify(x.pairs) !== JSON.stringify(b.pairs) || JSON.stringify(x.types) !== JSON.stringify(b.types))
          throw Error('文件配对已变化，请重新配对。');
        setPairs(x, chosen);
        x.types = selection.types;
      });
    });
    if (!sidebar.b!.paused) await schedule!.trigger();
  });
  register('review', async (id) => {
    if (browser.active) return browser.check();
    const s = ready(),
      b = await current(s);
    const pid =
      id ??
      (
        await v.window.showQuickPick(
          b.pairs.map((p) => ({ label: label(p), id: p.id })),
          { title: '选择配对' },
        )
      )?.id;
    const p = b.pairs.find((p) => p.id === pid);
    if (!p) return;
    const action = await v.window.showQuickPick(
      p.shelved ? ['恢复配对并重新检查'] : ['比较并选择版本', '逐行审阅与合并', '并排比较原文', '搁置此配对', '管理文件配对'],
      { title: label(p) },
    );
    if (!action) return;
    if (action === '管理文件配对') return v.commands.executeCommand(command('manage'));
    if (action === '并排比较原文') {
      const row = (await inspect(s)).rows.find((x) => x.pair.id === p.id);
      if (!row?.review) throw new Error(row?.status ?? '未找到该配对。');
      return compare(context.extensionUri, {
        localPath: p.local, remotePath: p.cloud,
        local: row.review.local, remote: row.review.remote,
        source: 'Overleaf Git', status: row.status,
      });
    }
    if (action !== '比较并选择版本' && action !== '逐行审阅与合并') {
      const change = () => update((x) => {
        if (x.pending) throw new Error('上轮操作待确认，请先同步。');
        const currentPair = x.pairs.find((y) => y.id === p.id);
        if (!currentPair || JSON.stringify(currentPair) !== JSON.stringify(p))
          throw Error('文件配对已变化，请重新检查。');
        currentPair.shelved = !p.shelved;
      });
      if (p.shelved && !b.paused) {
        await withBindingIndex(home, async () => {
          await assertNoNestedPairConflicts(await listBindings(home), root, [{ local: p.local }],
            { kind: 'git', site: CLOUD, projectId: b.project });
          await change();
        });
      } else await change();
      if (!b.paused && p.shelved) await schedule!.trigger();
      return;
    }
    const row = (await inspect(s)).rows.find((x) => x.pair.id === p.id);
    if (row) {
      if (action === '逐行审阅与合并') await openReview(p, row);
      else await openComparison(p, row);
    }
  });
  register('settings', async () => {
    if (browser.active) return browser.settings();
    const s = ready(),
      b = await current(s);
    const action = await v.window.showQuickPick(
      [
        b.paused ? '恢复同步' : '暂停同步',
        '更改同步模式',
        '设置间隔',
        '查看同步日志',
        '备份管理',
        '更新 Git 令牌',
        '断开项目',
      ],
      {
        title: '项目设置 · ' + modes[b.mode] + ' · ' + b.minutes + ' 分钟',
        placeHolder: basename(b.root) + ' ↔ ' + b.project,
      },
    );
    if (!action) return;
    if (action === '更改同步模式') {
      const m = await v.window.showQuickPick(
        (Object.keys(modes) as Binding['mode'][]).map((mode) => ({ mode, label: modes[mode] })),
        { title: '仅影响此项目', placeHolder: risk },
      );
      if (!m) return;
      if (
        m.mode === 'auto' &&
        b.mode !== 'auto' &&
        (await v.window.showWarningMessage(risk, { modal: true }, '启用自动双向')) !== '启用自动双向'
      )
        return;
      await update((x) => {
        x.mode = m.mode;
      });
      return;
    }
    if (action === '设置间隔') {
      const value = await v.window.showInputBox({
        title: '同步间隔（分钟）',
        value: String(b.minutes),
        prompt: '常用 2、5、10 分钟，可自定义 1–1440 分钟',
        validateInput: (n) =>
          Number.isInteger(+n) && +n >= 1 && +n <= 1440 ? undefined : '请输入 1–1440 的整数',
      });
      if (value)
        await update((x) => {
          x.minutes = Number(value);
        });
      return;
    }
    if (action === '更新 Git 令牌') {
      if ((await enterToken(context, b.project)) && !b.paused) await schedule!.trigger();
      return;
    }
    if (action === '查看同步日志')
      return showText('同步日志', await readFile(join(s.dir, 'events.log'), 'utf8').catch(() => '暂无记录'));
    if (action === '备份管理') return v.commands.executeCommand(command('backups'));
    if (action === '断开项目') {
      if ((await current(s)).pending)
        throw Error('当前目录的 Overleaf Git 存在未决记录，请先重新检查并核验，再断开。');
      if (
        (await v.window.showWarningMessage(
          '暂停并断开当前 Git 会话？',
          { modal: true, detail: '将停止本窗口定时同步，保留绑定、正文和备份。之后可重新连接并选择恢复。' },
          '断开',
        )) !== '断开'
      )
        return;
      await pause(true);
      if (store !== s || browser.active) throw Error('当前连接已变化，请重新检查。');
      await clearGitSession();
      return;
    }
    if (action === '暂停同步') return pause();
    await withBindingIndex(home, async () => {
      await assertNoNestedPairConflicts(await listBindings(home), root, b.pairs,
        { kind: 'git', site: CLOUD, projectId: b.project });
      await update((x) => {
        if (JSON.stringify(x.pairs) !== JSON.stringify(b.pairs) || !x.paused)
          throw Error('项目配对或状态已变化，请重新检查。');
        x.paused = false;
      });
    });
    await schedule!.trigger();
  });
  context.subscriptions.push({
    dispose() {
      active = false;
      schedule?.dispose();
      clearTimeout(automaticTimer);
    },
  });
  const folders = v.workspace.workspaceFolders;
  if (
    !v.workspace.isTrusted ||
    v.env.remoteName ||
    folders?.length !== 1 ||
    folders[0]!.uri.scheme !== 'file'
  )
    return;
  workspaceRoot = await realpath(folders[0]!.uri.fsPath);
  const savedFolder = context.workspaceState.get<unknown>(folderKey);
  folderRelative = typeof savedFolder === 'string' ? savedFolder : '';
  try {
    const selected = await resolveSyncFolder(workspaceRoot, savedFolder);
    root = selected.root;
    folderRelative = selected.relative;
    sidebar.folder = { relative: folderRelative };
    sidebar.refresh();
  } catch {
    folderInvalid = true;
    sidebar.folder = { relative: folderRelative, invalid: true };
    display('同步文件夹不可用', '请选择原文件夹或重新选择同步文件夹。原绑定和备份保留。');
  }
  const watcher = v.workspace.createFileSystemWatcher?.('**/*');
  if (watcher) {
    const check = (uri: v.Uri) => {
      if (!root || folderChanging || uri.scheme !== 'file') return;
      const changed = normalized(uri.fsPath), selected = normalized(root);
      if (selected === changed || selected.startsWith(changed + sep))
        void validateFolder().catch(() => {});
    };
    context.subscriptions.push(watcher, watcher.onDidDelete(check), watcher.onDidCreate(check));
  }
  const id = context.workspaceState.get<string>(key);
  if (id && !folderInvalid) await start(id, context.workspaceState.get<string>(generationKey) ?? 'legacy').catch((e) => {
    if (!(e instanceof StaleBindingError)) display('无法恢复绑定', message(e));
  });
  const secretsChanged = context.secrets.onDidChange?.(() => refreshBrowser());
  if (secretsChanged) context.subscriptions.push(secretsChanged);
  refreshBrowser();
}

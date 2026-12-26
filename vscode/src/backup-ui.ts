import * as v from 'vscode';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { BackupManager, type BackupEntry, type BackupSummary, type BackupFile } from './backup-data';
import { page, resources } from './webview';
import { readLocal, sha } from './local';
import { CLOUD } from '../../src/browser/protocol';
import { siteLabel } from '../../src/browser/site-label';
import { AssetHistory, type AssetBackupEntry } from './assets/history';
import { inspectBackupDestination, writeBackupDestination } from './assets/export-backup';

type Source = 'local' | 'remote' | 'target';
export type BackupCallbacks = {
  current?: { root?: string; project?: string };
  restore?: (entry: BackupEntry, fileIndex: number, source: Source) => Promise<void>;
  restoreAsset?: (entry: AssetBackupEntry, bytes: Buffer) => Promise<void>;
};
const sourceName = { local: '写前本地版本', remote: '写前网页版本', target: '当时准备应用的版本' };
const sourceText = (f: BackupFile, source: Source) =>
  source === 'local' ? f.beforeLocal : source === 'remote' ? f.beforeRemote : f.target;
export function backupExportName(path: string, time: number) {
  const stamp = new Date(time).toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '');
  return basename(path || 'backup.txt') + '.backup-' + stamp;
}
const backupSiteLabel = (site: string) => !site ? '' : site === CLOUD ? CLOUD : siteLabel(site) + ' · ' + sha(site).slice(0, 8);
const metadata = (entry: BackupSummary) => ({
  key: entry.key, kind: entry.kind, project: entry.project, root: entry.root, site: backupSiteLabel(entry.site),
  time: entry.time, size: entry.size, revision: entry.revision, pinned: entry.pinned, protectedReason: entry.protectedReason,
  operation: entry.operation, files: entry.files.map(({ local, remote }) => ({ local, remote })),
});

/** 离线管理两个连接方式的写前备份，正文只在用户展开时发送到页面。 */
export async function openBackupManager(context: v.ExtensionContext, callbacks: BackupCallbacks = {}): Promise<void> {
  const manager = new BackupManager(context.globalStorageUri.fsPath);
  const assets = new AssetHistory(context.globalStorageUri.fsPath);
  const panel = v.window.createWebviewPanel('overleafSync.backups', '备份管理', v.ViewColumn.Active, {
    ...resources(context.extensionUri), retainContextWhenHidden: true,
  });
  const view = panel.webview;
  let closed = false, queue = Promise.resolve();
  let pendingPlan: Awaited<ReturnType<BackupManager['plan']>> | undefined, pendingDescriptions: string[] = [];
  async function refresh() {
    const entries = await manager.list(), settings = await manager.getSettings();
    const assetEntries = await assets.listBackups();
    if (!closed) await view.postMessage({ kind: 'model', entries: entries.map(metadata), settings,
      assetEntries: assetEntries.map((entry) => ({ ...entry, site: backupSiteLabel(entry.site) })),
      root: callbacks.current?.root, project: callbacks.current?.project });
  }
  async function notice(message: string) { if (!closed) await view.postMessage({ kind: 'notice', message }); }
  async function saveBackup(bytes: Buffer, root: string, name: string) {
    const dest = await v.window.showSaveDialog({ title: '另存备份内容', defaultUri: v.Uri.file(join(root || homedir(), name)) });
    if (!dest) return;
    if (dest.scheme !== 'file') throw Error('请选择本机保存位置。');
    const dirty = (path: string) => v.workspace.textDocuments.some(doc => doc.uri.scheme === 'file' &&
      doc.isDirty && doc.uri.fsPath.normalize('NFC').toLowerCase() === path.normalize('NFC').toLowerCase());
    const target = await inspectBackupDestination(dest.fsPath, dirty);
    if (target.beforeHash !== null && await v.window.showWarningMessage('目标文件已存在，确认覆盖？', {
      modal: true, detail: target.target,
    }, '覆盖文件') !== '覆盖文件') return;
    await writeBackupDestination(context.globalStorageUri.fsPath, target, bytes, dirty);
    await notice('已另存备份。');
  }
  async function getFile(m: Record<string, unknown>) {
    if (typeof m.key !== 'string' || !Number.isInteger(m.index) || (m.index as number) < 0 ||
      !['local', 'remote', 'target'].includes(String(m.source))) throw Error('备份选择无效。');
    const entry = await manager.get(m.key), index = m.index as number, file = entry.files[index];
    if (!file) throw Error('备份文件不存在。');
    return { entry, index, file, source: m.source as Source };
  }
  async function plan(keys: unknown, request: unknown) {
    pendingPlan = undefined; pendingDescriptions = [];
    if (!Number.isSafeInteger(request) || !Array.isArray(keys) || keys.length > 100000 || keys.some((k) => typeof k !== 'string')) throw Error('备份选择无效。');
    const result = await manager.plan([...new Set(keys)] as string[]);
    const all = await manager.list(), byKey = new Map(all.map((e) => [e.key, e]));
    if (!result.count) { await view.postMessage({ kind: 'cleanupDone', keys: [] }); await notice(result.blocked.length ? '所选备份均受保护，未删除。' : '没有可以清理的备份。'); return; }
    pendingDescriptions = result.items.map(({ key }) => {
      const e = byKey.get(key);
      return e ? `${e.project || '未知项目'} · ${new Date(e.time).toLocaleString()} · ${e.files.map((f) => f.local).join('、')} · ${e.operation}` : '项目未知';
    });
    pendingPlan = result;
    await view.postMessage({ kind: 'cleanupPreview', request, items: pendingDescriptions, bytes: result.bytes, blocked: result.blocked.length });
  }
  async function confirmPlan() {
    const result = pendingPlan;
    if (!result) throw Error('请先重新预览要删除的备份。');
    const examples = pendingDescriptions.slice(0, 5).map(s => s.length > 260 ? s.slice(0, 257) + '…' : s);
    const remainder = result.count > examples.length ? `\n其余 ${result.count - examples.length} 份已在页面列出。` : '';
    const blocked = result.blocked.length ? `\n另有 ${result.blocked.length} 份受保护，将保留。` : '';
    if (await v.window.showWarningMessage(`确认删除 ${result.count} 份备份？`, {
      modal: true,
      detail: `预计释放 ${(result.bytes / 1024 / 1024).toFixed(2)} MB。删除后无法从插件中恢复。${blocked}\n\n${examples.join('\n')}${remainder}`,
    }, '确认删除') !== '确认删除') { await notice('已取消清理，可继续查看待删除清单。'); return; }
    pendingPlan = undefined; pendingDescriptions = [];
    let removed: { count: number; bytes: number } | undefined;
    try { removed = await manager.remove(result); }
    finally {
      await view.postMessage({ kind: 'cleanupDone', keys: result.items.map(item => item.key) });
      await refresh();
    }
    await notice(`已删除 ${removed.count} 份备份，释放 ${(removed.bytes / 1024 / 1024).toFixed(2)} MB。`);
  }
  const relay = view.onDidReceiveMessage((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('kind' in raw)) return;
    const m = raw as Record<string, unknown>;
    queue = queue.then(async () => {
      if (closed) return;
      if (m.kind === 'ready') return refresh();
      if (m.kind === 'assetExport' || m.kind === 'assetRestore') {
        if (typeof m.id !== 'string') throw Error('备份选择无效。');
        const { entry, bytes } = await assets.getBackup(m.id);
        if (m.kind === 'assetExport') {
          await saveBackup(bytes, entry.root, backupExportName(entry.direction === 'upload' ? entry.remote : entry.local, entry.time));
        } else {
          if (entry.protectedReason) throw Error('传输结果待核验，请先完成核验再恢复。');
          if (!callbacks.restoreAsset) throw Error('请先重新连接此备份对应的项目。');
          await callbacks.restoreAsset(entry, bytes);
        }
        return;
      }
      if (m.kind === 'assetDelete') {
        if (!Array.isArray(m.entries) || !m.entries.length || m.entries.length > 10000 ||
            m.entries.some(x => !x || typeof x.id !== 'string' || typeof x.revision !== 'string')) throw Error('备份选择无效。');
        const all = await assets.listBackups(), selected = m.entries.map(x => all.find(e => e.id === x.id && e.revision === x.revision));
        if (selected.some(x => !x || x.protectedReason) || new Set(m.entries.map(x => x.id)).size !== m.entries.length) throw Error('备份已变化或受保护，请刷新后重试。');
        const size = selected.reduce((n, e) => n + e!.size, 0);
        const names = selected.slice(0, 5).map(e => e!.direction === 'upload' ? e!.remote : e!.local);
        if (await v.window.showWarningMessage(`确认删除 ${selected.length} 份文件备份？`, {
          modal: true, detail: `预计释放 ${(size / 1048576).toFixed(2)} MB。删除后无法从插件中恢复。\n\n${names.join('\n')}`,
        }, '确认删除') !== '确认删除') return;
        try { for (const e of selected) await assets.deleteBackup(e!.id, e!.revision); }
        finally { await refresh(); }
        await notice(`已删除 ${selected.length} 份文件备份。`);
        return;
      }
      if (m.kind === 'discardPlan') { pendingPlan = undefined; pendingDescriptions = []; return; }
      if (m.kind === 'confirmPlan') return confirmPlan();
      if (m.kind === 'detail') {
        if (typeof m.key !== 'string') throw Error('备份选择无效。');
        const e = await manager.get(m.key);
        await view.postMessage({ kind: 'detail', entry: { key: e.key, revision: e.revision, files: e.files } });
      } else if (m.kind === 'pin') {
        pendingPlan = undefined; pendingDescriptions = [];
        if (typeof m.key !== 'string' || typeof m.pinned !== 'boolean') throw Error('备份选择无效。');
        await manager.setPinned(m.key, m.pinned); await refresh(); await notice(m.pinned ? '已标记保留。' : '已取消保留标记。');
      } else if (m.kind === 'settings') {
        if (typeof m.enabled !== 'boolean' || !Number.isInteger(m.days) || (m.days as number) < 1 || (m.days as number) > 36500 ||
          !Number.isInteger(m.keep) || (m.keep as number) < 1 || (m.keep as number) > 10000) throw Error('请输入有效的保留天数与份数。');
        await manager.setSettings({ enabled: m.enabled, days: m.days as number, keep: m.keep as number });
        await refresh(); await notice(m.enabled ? '已开启自动清理，保留规则将在下次启动插件时生效。' : '自动清理已关闭。');
      } else if (m.kind === 'plan') await plan(m.keys, m.request);
      else if (m.kind === 'planKeep') {
        if (!Array.isArray(m.keys) || m.keys.some((k) => typeof k !== 'string') || !Number.isInteger(m.keep) || (m.keep as number) < 1 || (m.keep as number) > 10000) throw Error('请输入有效的保留份数。');
        const all = await manager.list(), protectedKeys = new Set<string>(), groups = new Map<string, BackupSummary[]>();
        for (const e of all) for (const f of e.files) {
          const group = JSON.stringify([e.kind, e.root, e.site, e.project, f.local, f.remote]);
          const a = groups.get(group) ?? []; a.push(e); groups.set(group, a);
        }
        for (const group of groups.values()) for (const e of group.sort((a, b) => b.time - a.time).slice(0, m.keep as number)) protectedKeys.add(e.key);
        await plan((m.keys as string[]).filter((key) => !protectedKeys.has(key)), m.request);
      } else if (['copy', 'export', 'compare', 'restore'].includes(String(m.kind))) {
        const { entry, index, file, source } = await getFile(m), text = sourceText(file, source);
        if (m.kind === 'copy') { await v.env.clipboard.writeText(text); await notice('已复制备份内容。'); }
        else if (m.kind === 'export') {
          const name = backupExportName(file.local, entry.time);
          await saveBackup(Buffer.from(text, 'utf8'), entry.root, name);
        } else if (m.kind === 'compare') {
          if (!entry.root) throw Error('此旧备份缺少本地目录，请先另存查看。');
          await readLocal(entry.root, file.local);
          const current = await v.workspace.openTextDocument(v.Uri.file(join(entry.root, file.local)));
          const saved = await v.workspace.openTextDocument({ content: text, language: 'plaintext' });
          await v.commands.executeCommand('vscode.diff', current.uri, saved.uri, `${file.local} · 当前本地 ↔ ${sourceName[source]}`);
        } else {
          if (!callbacks.restore) throw Error('请先重新连接此备份对应的项目。');
          await callbacks.restore(entry, index, source);
        }
      }
    }).catch(async (err) => notice(err instanceof Error ? err.message : String(err)));
  });
  panel.onDidDispose(() => { closed = true; relay.dispose(); });
  view.html = page(view, context.extensionUri, 'backups', body);
}

const body = `
<header><div class="frame"><p class="eyebrow">OVERLEAF 文件同步</p><h1>备份管理</h1><p class="lead">查看本机写入前的版本，恢复需要的内容，清理不再使用的记录。</p></div></header>
<main class="frame">
<div class="stats" aria-label="备份概况">
  <div class="stat"><span>备份总数</span><strong id="statsCount">—</strong></div><div class="stat"><span>占用空间</span><strong id="statsSize">—</strong></div>
  <div class="stat"><span>涉及项目</span><strong id="statsProjects">—</strong></div><div class="stat"><span>已标记保留</span><strong id="statsPinned">—</strong></div>
</div>
<section class="panel"><h2>筛选备份</h2><div class="filters">
<label>搜索项目、目录或文件<input id="search" type="search" placeholder="输入名称或路径"></label>
<label>范围<select id="scope"><option value="current" id="scopeCurrent">当前项目目录</option><option value="all">全部项目</option></select></label>
<label>连接方式<select id="kind"><option value="">全部方式</option><option value="git">Overleaf Git</option><option value="browser">浏览器</option></select></label>
<label>站点<select id="site"><option value="">全部站点</option></select></label>
<label>操作类型<select id="operation"><option value="">全部操作</option></select></label>
<label>开始日期<input type="date" id="fromDate"></label><label>结束日期<input type="date" id="toDate"></label></div>
<div class="actions"><button class="outline" id="selectVisible">选择已显示项</button><button id="clear">清除选择</button><button class="outline" id="deleteSelected">预览删除所选</button><span id="shown" class="subtle"></span></div>
</section>
<section class="panel"><h2>批量清理</h2><p class="subtle">清理仅作用于已显示的备份，需要时请先加载更多。同一批次的备份会作为一条记录处理。</p>
<div class="actions"><label>超过 <input type="number" id="olderDays" min="1" value="90"> 天</label><button class="outline" id="cleanOlder">预览按时间清理</button>
<label>每个文件保留最近 <input type="number" id="keepCount" min="1" value="30"> 份</label><button class="outline" id="cleanKeep">预览按数量清理</button></div>
</section>
<section class="panel" id="cleanupPreview" hidden aria-label="待删除备份清单"><h2>待删除备份清单</h2><p id="cleanupSummary"></p><p class="subtle">请查看完整清单，确认后进入最终删除确认。</p><ol id="cleanupList"></ol><div class="row"><span id="cleanupShown" class="subtle"></span><button class="outline" id="cleanupMore" hidden>显示更多待删项</button></div><div class="actions"><button class="primary" id="confirmCleanup">确认删除这些备份</button><button class="outline" id="cancelCleanup">取消</button></div></section>
<section class="panel"><h2>自动清理设置</h2><div class="setting"><label class="toggle"><input id="auto" type="checkbox"> 开启自动清理</label><label>保留天数<input type="number" id="days" min="1" max="36500"></label><label>每个文件至少保留份数<input type="number" id="keep" min="1" max="10000"></label><button class="outline" id="saveSettings">保存设置</button></div><p class="subtle">默认关闭。启用后会保留近指定天数和每个文件最近的指定份数。</p></section>
<section class="panel"><h2>文件传输备份</h2><p class="subtle">手动勾选备份时保存被覆盖的旧文件。文件备份不自动清理，可按上方条件筛选。</p><div class="actions"><button class="outline" id="assetSelect">选择已显示项</button><button class="outline" id="assetDelete">删除所选</button><span id="assetShown" class="subtle"></span></div><div id="assetEntries" aria-label="文件传输备份列表"></div><button class="outline" id="assetMore" hidden>显示更多文件备份</button></section>
<p class="notice" id="notice" role="status"></p><div id="entries" aria-label="备份列表"></div><button class="outline" id="showMore" hidden>显示更多</button>
</main>`;

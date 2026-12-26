import * as v from 'vscode';
import { randomBytes } from 'node:crypto';
import { siteLabel } from '../../../src/browser/site-label';
import { resources } from '../webview';
import { safePath } from '../local';
import { AssetManager } from './manager';
import type { AssetDirection, AssetListing, AssetSession, LocalSelection, RemoteSelection, TransferPlan } from './types';
import type { PendingRecord } from './history';

/** All paths and decisions are held by the extension host, never trusted from the webview. */
export async function openTransferPanel(context: v.ExtensionContext, session: AssetSession): Promise<void> {
  const panel = v.window.createWebviewPanel('overleafSync.transfer', '文件传输', v.ViewColumn.Active,
    { ...resources(context.extensionUri), retainContextWhenHidden: true });
  const view = panel.webview, manager = new AssetManager(session);
  let closed = false, busy = false, transferring = false, hasRun = false, direction: AssetDirection = 'upload';
  let listing: AssetListing = { files: [], folders: [] }, local: LocalSelection | undefined;
  let localPaths: string[] = [];
  let remote: RemoteSelection | undefined, remoteTarget = '', localTarget = '', plan: TransferPlan | undefined;
  let uncertain: PendingRecord[] = [];
  let virtualFolders = new Set<string>(), controller: AbortController | undefined, running: Promise<unknown> | undefined;
  let notice = '', backup = false;
  const finish = new Promise<void>((resolve) => panel.onDidDispose(() => {
    closed = true;
    controller?.abort();
    void Promise.resolve(running).then(() => resolve(), () => resolve());
  }));

  function folders() { return ['', ...new Set([...listing.folders, ...virtualFolders])]; }
  function publicState() {
    return {
      project: session.projectId, site: session.site, connection: session.kind === 'git' ? 'Overleaf Git' : '浏览器',
      root: session.root, direction, listing: { files: listing.files.map(({ path, size }) => ({ path, size })), folders: folders() },
      sourceLabel: direction === 'upload' ? local ? `${local.mode === 'folder' ? '文件夹' : '文件'} · ${local.files.length} 项` : ''
        : remote ? remote.mode === 'folder' ? `网页文件夹 · ${remote.paths[0]}` : `网页文件 · ${remote.paths.length} 项` : '',
      sourceMode: direction === 'upload' ? local?.mode : remote?.mode,
      targetLabel: direction === 'upload' ? remoteTarget || '项目根目录' : localTarget,
      remoteTarget, localTarget, plan, notice, busy, transferring, hasRun, backup,
      uncertain: uncertain.map(({ id, direction: d, local: file, remote: path, time, site, projectId, kind }) =>
        ({ id, direction: d, local: file, remote: path, time, site, projectId, connection: kind === 'git' ? 'Overleaf Git' : '浏览器' })),
    };
  }
  async function update(message = '') {
    if (message) notice = message;
    if (!closed) await view.postMessage({ kind: 'state', state: publicState() });
  }
  async function refresh() {
    await session.current();
    listing = await manager.listRemote();
    uncertain = await manager.listUncertain();
    if (!listing.folders.includes(remoteTarget) && !virtualFolders.has(remoteTarget)) remoteTarget = '';
  }
  function clearPlan() { plan = undefined; backup = false; hasRun = false; notice = ''; }
  function validFolder(value: unknown): value is string {
    return typeof value === 'string' && folders().includes(value);
  }
  function checkedPaths(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || value.length > 10000 || value.some((x) => typeof x !== 'string'))
      throw Error('请选择网页文件。');
    const known = new Set(listing.files.map((file) => file.path));
    const paths = [...new Set(value as string[])];
    if (paths.length !== value.length || paths.some((path) => !known.has(path))) throw Error('网页清单已变化，请刷新后重新选择。');
    return paths;
  }
  async function chooseLocal(mode: 'files' | 'folder') {
    const chosen = await v.window.showOpenDialog({
      title: mode === 'files' ? '选择要上传的文件' : '选择要上传的文件夹',
      canSelectFiles: mode === 'files', canSelectFolders: mode === 'folder', canSelectMany: mode === 'files',
      openLabel: '选择', defaultUri: v.Uri.file(session.root),
    });
    if (!chosen?.length) return;
    if (chosen.some((u) => u.scheme !== 'file') || (mode === 'folder' && chosen.length !== 1)) throw Error('请选择本机文件或文件夹。');
    const picked = chosen.map((u) => u.fsPath);
    const nextPaths = mode === 'files' && local?.mode === 'files' ? [...new Set([...localPaths, ...picked])] : picked;
    local = await manager.scanLocal(nextPaths, mode);
    localPaths = nextPaths;
    clearPlan();
  }
  async function chooseTarget() {
    const chosen = await v.window.showOpenDialog({ title: '选择下载保存目录', canSelectFiles: false,
      canSelectFolders: true, canSelectMany: false, openLabel: '选择保存目录', defaultUri: v.Uri.file(session.root) });
    if (!chosen?.length) return;
    if (chosen.length !== 1 || chosen[0]!.scheme !== 'file') throw Error('请选择本机文件夹。');
    localTarget = chosen[0]!.fsPath;
    clearPlan();
  }
  async function addFolder(parent: unknown) {
    if (!validFolder(parent)) throw Error('请选择有效的网页目标目录。');
    const badName = (s: string) => !s.trim() || s !== s.trim() || /[\\/\x00-\x1f:]/.test(s) ||
      s === '.' || s === '..' || /[. ]$/.test(s) || /^\.git$/i.test(s);
    const name = await v.window.showInputBox({ title: '新建网页目标文件夹', prompt: '输入一个文件夹名称，将在开始传输时创建。',
      validateInput: (s) => badName(s) ? '请输入有效的单级文件夹名称。' : undefined });
    if (!name) return;
    if (badName(name)) throw Error('文件夹名称无效。');
    const path = parent ? `${parent}/${name}` : name;
    safePath(path);
    const folded = path.normalize('NFC').toLowerCase();
    if (listing.files.some((f) => f.path.normalize('NFC').toLowerCase() === folded) || folders().some((f) => f.normalize('NFC').toLowerCase() === folded))
      throw Error('目标位置已存在同名文件或文件夹。');
    virtualFolders.add(path); remoteTarget = path; clearPlan();
  }
  async function prepare() {
    if (direction === 'upload') {
      if (!local?.files.length) throw Error('请先选择要上传的文件或文件夹。');
      if (!validFolder(remoteTarget)) throw Error('请重新选择网页目标目录。');
      plan = await manager.plan('upload', local, remoteTarget);
    } else {
      if (!remote) throw Error('请先选择网页文件或文件夹。');
      if (remote.mode === 'files') checkedPaths(remote.paths);
      else if (remote.paths.length !== 1 || !listing.folders.includes(remote.paths[0]!)) throw Error('网页文件夹已变化，请刷新后重新选择。');
      if (!localTarget) throw Error('请先选择本地保存目录。');
      plan = await manager.plan('download', remote, localTarget);
    }
    backup = false;
    hasRun = false;
  }
  async function execute() {
    if (!plan) throw Error('请先生成传输清单。');
    const current = plan;
    if (current.items.some((item) => item.selected && item.status === 'conflict')) throw Error('请先处理所有同名文件。');
    const candidates = current.items.filter((item) => item.selected && item.status === 'pending' && item.action !== 'skip');
    if (!candidates.length) throw Error('请先选择要传输的文件。');
    const replace = candidates.filter((item) => item.action === 'replace');
    if (replace.length) {
      const confirm = await v.window.showWarningMessage(`确认覆盖 ${replace.length} 个文件？`, {
        modal: true,
        detail: `${session.kind === 'git' ? 'Overleaf Git' : '浏览器'} · ${siteLabel(session.site)} · ${session.projectId}\n` +
          `${backup ? '将先备份旧文件。' : '本次不备份旧文件。'}\n` + replace.slice(0, 8).map((x) => x.target).join('\n') +
          (replace.length > 8 ? `\n其余 ${replace.length - 8} 个文件请在清单核对。` : ''),
      }, '确认传输');
      if (confirm !== '确认传输') { notice = '已取消传输。'; return; }
      if (closed || current !== plan) throw Error('传输清单已变化，请重新检查。');
    }
    controller = new AbortController();
    hasRun = true;
    transferring = true;
    void update();
    running = manager.execute(current, { backup, signal: controller.signal, onProgress: (next) => { plan = next; void update(); } });
    try {
      const result = await running as Awaited<ReturnType<AssetManager['execute']>>;
      current.items = result.items;
      plan = current;
      uncertain = await manager.listUncertain();
      notice = result.cancelled ? '已停止后续传输，已完成的文件保留。' : '本次传输已结束。';
      try { listing = await manager.listRemote(); }
      catch { notice += ' 网页清单未能刷新，请重新检查连接。'; }
    } finally { transferring = false; controller = undefined; running = undefined; }
  }
  const listener = view.onDidReceiveMessage((value: unknown) => {
    if (!value || typeof value !== 'object' || closed) return;
    const m = value as Record<string, unknown>;
    if (m.kind === 'cancel') { controller?.abort(); return; }
    if (busy) return;
    const task = async () => {
      switch (m.kind) {
        case 'ready': await refresh(); break;
        case 'refresh': await refresh(); clearPlan(); break;
        case 'direction':
          if (m.value !== 'upload' && m.value !== 'download') throw Error('请选择传输方向。');
          direction = m.value; local = undefined; localPaths = []; remote = undefined; clearPlan(); break;
        case 'chooseFiles': await chooseLocal('files'); break;
        case 'chooseFolder': await chooseLocal('folder'); break;
        case 'clearSource': local = undefined; localPaths = []; remote = undefined; clearPlan(); break;
        case 'chooseTarget': await chooseTarget(); break;
        case 'remoteTarget': if (!validFolder(m.path)) throw Error('目标目录无效。'); remoteTarget = m.path; clearPlan(); break;
        case 'newFolder': await addFolder(m.parent); break;
        case 'remoteFiles': remote = { mode: 'files', paths: checkedPaths(m.paths) }; clearPlan(); break;
        case 'remoteFolder':
          if (typeof m.path !== 'string' || !listing.folders.includes(m.path)) throw Error('请选择已有的网页文件夹。');
          remote = { mode: 'folder', paths: [m.path] }; clearPlan(); break;
        case 'prepare': await prepare(); break;
        case 'decide': {
          if (!plan || typeof m.id !== 'string' || !plan.items.some((x) => x.id === m.id) ||
            !['include', 'skip', 'replace', 'rename'].includes(String(m.action))) throw Error('传输选择无效。');
          if (m.action === 'rename' && (typeof m.name !== 'string' || !m.name || m.name.length > 255)) throw Error('目标名称无效。');
          plan = await manager.decide(plan, m.id, m.action as 'include' | 'skip' | 'replace' | 'rename', m.name as string | undefined);
          break;
        }
        case 'batch': {
          if (!plan || !['include', 'skip', 'replace'].includes(String(m.action)) || !Array.isArray(m.ids) || m.ids.length > plan.items.length)
            throw Error('批量选择无效。');
          for (const id of m.ids) {
            if (typeof id !== 'string' || !plan.items.some((x) => x.id === id)) throw Error('批量选择无效。');
            if (m.action === 'replace' && plan.items.some((x) => x.id === id && x.conflict === 'batch'))
              throw Error('同一批文件的目标名称重复，请先修改目标名或跳过。');
            plan = await manager.decide(plan, id, m.action as 'include' | 'skip' | 'replace');
          }
          break;
        }
        case 'batchDuplicates': {
          if (!plan || (m.action !== 'skip' && m.action !== 'replace')) throw Error('批量选择无效。');
          plan = await manager.decideDuplicates(plan, m.action);
          break;
        }
        case 'backup': if (typeof m.value !== 'boolean') throw Error('备份设置无效。'); backup = m.value; break;
        case 'execute': await execute(); break;
        case 'retry': {
          if (!plan || (m.id !== undefined && typeof m.id !== 'string')) throw Error('传输清单已失效，请重新选择。');
          const failures = plan.items.filter((item) => item.status === 'failed' && (m.id === undefined || m.id === item.id));
          if (!failures.length) throw Error('没有可重新检查的失败项。');
          for (const item of failures) plan = await manager.decide(plan, item.id, 'include');
          notice = '已重新检查失败项，请核对清单后再开始传输。';
          break;
        }
        case 'verify': {
          if (typeof m.id !== 'string' || !uncertain.some((entry) => entry.id === m.id)) throw Error('待核验记录不存在，请重新检查。');
          const result = await manager.verify(m.id);
          uncertain = await manager.listUncertain();
          const item = plan?.items.find((entry) => entry.receiptId === m.id);
          if (item) {
            item.receiptId = undefined;
            if (result.status === 'success') { item.status = 'success'; item.action = 'transfer'; item.message = undefined; }
            else { item.status = 'failed'; item.action = 'skip'; item.selected = false; item.message = '目标保持原状。请重新选择并核对后再传输。'; }
          }
          notice = result.message;
          break;
        }
        case 'review': await v.commands.executeCommand('workbench.view.extension.overleafSync'); break;
        default: return;
      }
    };
    busy = true;
    void update();
    void task().catch((error: unknown) => { notice = error instanceof Error ? error.message : '操作失败，请重新检查。'; })
      .finally(() => { busy = false; void update(); });
  });
  panel.onDidDispose(() => listener.dispose());
  view.html = transferPage(view, context.extensionUri);
  return finish;
}

function transferPage(view: v.Webview, uri: v.Uri) {
  const nonce = randomBytes(16).toString('hex');
  const url = (dir: string, file: string) => view.asWebviewUri(v.Uri.joinPath(uri, dir, file));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${url('assets', 'ui.css')}"><link rel="stylesheet" href="${url('assets', 'transfer.css')}">
  </head><body>${transferBody}<script nonce="${nonce}" src="${url('dist', 'transfer.js')}"></script></body></html>`;
}

export const transferBody = `
<header><div class="frame"><p class="eyebrow">OVERLEAF 文件同步</p><h1>文件传输</h1>
<p class="lede" id="project">正在读取项目…</p><p id="limits" class="subtle compact" hidden>浏览器连接单个文件限 50 MiB，网页平台可能有其他限制。</p></div></header>
<main class="frame"><p id="notice" class="status" role="status" aria-live="polite"></p>
<section id="uncertainSection" hidden><div class="section-head"><div><h2>有传输需要核验</h2><p class="subtle">连接中断时的写入结果尚未确定。请先检查，避免重复传输。</p></div></div><div class="content"><div id="uncertainItems" class="file-list"></div></div></section>
<section><div class="section-head"><div><h2>1. 选择传输方向</h2><p class="subtle">选择来源和目标，确认清单后开始传输。</p></div></div>
<div class="content"><div class="directions"><button id="upload" class="direction" type="button" aria-pressed="true"><strong>本地 → 网页</strong><span>将电脑上的文件上传到项目</span></button><button id="download" class="direction" type="button" aria-pressed="false"><strong>网页 → 本地</strong><span>将项目里的文件下载到电脑</span></button></div></div></section>
<section><div class="section-head"><div><h2>2. 选择文件和位置</h2><p class="subtle">单独选择的文件直接放入目标目录。选择文件夹时保留内部结构。</p></div><button type="button" id="refresh" class="outline compact">刷新网页文件</button></div>
<div class="content"><div class="flow"><div class="pane" id="sourcePane"><div class="pane-head"><strong id="sourceHeading">本地来源</strong></div><div class="pane-body">
<div id="localSource"><div class="actions"><button type="button" class="outline" id="chooseFiles">选择文件</button><button type="button" class="outline" id="chooseFolder">选择文件夹</button><button type="button" class="outline" id="clearSource" hidden>清除选择</button></div><span id="sourceLabel" class="path subtle">尚未选择文件</span></div>
<div id="remoteSource" hidden><label>搜索网页文件<input id="remoteSearch" type="search" placeholder="输入文件名或路径"></label><div class="file-list" id="remoteFiles" aria-label="网页文件列表"></div><div class="actions"><button type="button" class="outline" id="selectRemoteFiles">使用选中的文件</button><button type="button" class="outline" id="selectRemoteAll">全选当前结果</button></div><div class="folder-control"><label>或选择整个网页文件夹<select id="remoteSourceFolder"></select></label><button type="button" class="outline" id="selectRemoteFolder">选择文件夹</button></div><span id="remoteSourceLabel" class="path subtle"></span></div>
</div></div><div class="arrow" aria-hidden="true">→</div><div class="pane remote" id="targetPane"><div class="pane-head"><strong id="targetHeading">网页目标</strong></div><div class="pane-body"><div id="remoteDestination"><div class="folder-control"><label>保存到网页文件夹<select id="remoteTarget"></select></label><button type="button" class="outline" id="newFolder">新建文件夹</button></div><span class="path subtle" id="remoteTargetLabel">项目根目录</span></div><div id="localDestination" hidden><button type="button" class="outline" id="chooseTarget">选择本地保存目录</button><span id="localTargetLabel" class="path subtle">尚未选择目录</span></div></div></div></div>
<div class="actions prepare-actions"><button type="button" class="primary" id="prepare">查看传输清单</button></div></div></section>
<section id="planSection" hidden><div class="section-head"><div><h2>3. 核对传输清单</h2><p class="subtle">文件夹默认选择图片和 PDF。其他文件可手动勾选。</p></div><span id="summary" class="totals"></span></div><div class="content">
<div class="duplicates" id="duplicates" hidden><div><strong id="duplicatesCount"></strong><p class="subtle compact">仅处理清单中已勾选、尚未决定的重复项，包含搜索隐藏项。</p></div><div class="actions"><button type="button" id="skipDuplicates" class="outline">全部跳过重复项</button><button type="button" id="replaceDuplicates" class="outline">全部覆盖重复项</button></div></div>
<div class="plan-toolbar"><label>搜索清单<input id="planSearch" type="search" placeholder="输入文件名或路径"></label><button type="button" id="includeAll" class="outline">选择显示项</button><button type="button" id="skipAll" class="outline">跳过显示项</button><button type="button" id="replaceAll" class="outline" hidden>覆盖显示的冲突项</button></div>
<div id="warnings" class="warning" role="status"></div><div id="planItems" class="file-list"></div><label class="backup"><input type="checkbox" id="backup"> 覆盖前备份旧文件</label><p class="subtle compact">默认不备份。已配对的文本文件需要通过原有文本同步处理。</p>
<div id="progressArea" hidden><progress id="progress" max="100" value="0"></progress><p id="progressText" class="subtle"></p></div>
<footer><span class="totals" id="footerSummary"></span><div class="actions"><button type="button" id="cancel" class="outline" hidden>停止传输</button><button type="button" id="retry" class="outline" hidden>重试失败项</button><button type="button" id="execute" class="primary">开始传输</button></div></footer></div></section>
</main>`;

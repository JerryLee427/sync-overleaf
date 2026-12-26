import * as vscode from 'vscode';
import { page, resources } from './webview';
import type { Location } from './locations';
import { join } from 'node:path';
import { readFile, unlink } from 'node:fs/promises';
import { atomic, missing, sha } from './local';
import { parts, type Part } from './regions';
import { assemble } from './assemble';
import { reviewSummary } from './review-summary';
import type { Review, Choice } from './engine';

function validate(d: Part[], r: Review) {
  if (
    !Array.isArray(d) ||
    !d.length ||
    d.length > 20000 ||
    d.some(
      (x) =>
        !x ||
        ['value', 'local', 'remote', 'base'].some((k) => typeof x[k as keyof Part] !== 'string') ||
        typeof x.open !== 'boolean' ||
        (x.origin !== undefined && !['local', 'remote', 'backup', 'both', 'custom'].includes(x.origin)),
    ) ||
    d.map((x) => x.local).join('') !== r.local ||
    d.map((x) => x.remote).join('') !== r.remote ||
    (r.target !== undefined && d.map((x) => x.backup ?? '').join('') !== r.target) ||
    (r.target === undefined && d.some((x) => x.origin === 'backup')) ||
    assemble(d).length > 2097152
  )
    throw new Error('区间数量、大小或原文有误。');
}
const panels = new Map<string, { panel: vscode.WebviewPanel; fingerprint: string }>();
export async function reviewPanel(
  uri: vscode.Uri,
  dir: string,
  title: string,
  r: Review,
  apply: (c: Choice) => Promise<void>,
  restoring = false,
  at?: Location,
  conflict = false,
  paths?: { local: string; remote: string },
  transport: 'git' | 'browser' = 'git',
) {
  if (restoring && r.target === undefined) throw new Error('缺少备份候选稿。');
  // Include the backup text identity, so drafts from different backups never overwrite each other.
  const draftId = r.draftId ?? r.id;
  const path = join(dir, restoring ? 'restore-' + draftId + '-' + sha(r.target!) + '.json' : 'draft-' + draftId + '.json');
  const existing = panels.get(path);
  if (existing) {
    existing.panel.reveal();
    if (existing.fingerprint === r.fingerprint) {
      await existing.panel.webview.postMessage({ kind: 'jump', at });
      return true;
    }
    const reload = await vscode.window.showWarningMessage(
      '原文已有更新，要重新比较吗？',
      { modal: true, detail: '重新比较会关闭旧审阅页。已保存的草稿可展开对照。' },
      '重新比较',
    );
    if (!reload) return false;
    existing.panel.dispose();
  }
  const comparison = restoring ? r : { ...r, target: undefined };
  let blocks = parts(comparison),
    previous: string | undefined;
  try {
    const d = JSON.parse(await readFile(path, 'utf8'));
    if (d.fingerprint === r.fingerprint) {
      blocks = d.blocks;
    } else previous = assemble(d.blocks);
  } catch (e) {
    if (!missing(e)) throw new Error('无法打开草稿，请检查本地存储。');
  }
  if (Array.isArray(blocks) && blocks.length > 20000) {
    await vscode.window.showWarningMessage('差异超过 20,000 个区间，无法打开逐行审阅。请拆分文件或缩小差异后重试。');
    return false;
  }
  validate(blocks, comparison);
  const panel = vscode.window.createWebviewPanel(
    'overleafSync.review',
    (conflict ? '冲突 · ' : '合并 · ') + title.split('  ↔  ')[0],
    vscode.ViewColumn.Active,
    { ...resources(uri), retainContextWhenHidden: true },
  );
  panels.set(path, { panel, fingerprint: r.fingerprint });
  const view = panel.webview;
  let queue = Promise.resolve(),
    finished = false;
  const relay = view.onDidReceiveMessage((msg) => {
    queue = queue
      .then(async () => {
        if (finished) return;
        if (msg.kind === 'ready') {
          await view.postMessage({
            kind: 'init',
            title,
            paths,
            blocks,
            previous,
            base: r.base,
            at,
            conflict,
            restoring,
          });
          return;
        }
        if (msg.kind !== 'draft' && msg.kind !== 'apply') return;
        validate(msg.blocks, comparison);
        const edited: Part[] = msg.blocks;
        if (msg.kind === 'draft') {
          if (previous !== undefined) await atomic(path + '.previous', previous);
          await atomic(path, JSON.stringify({ fingerprint: r.fingerprint, blocks: edited }));
          await view.postMessage({ kind: 'saved' });
          return;
        }
        if (edited.some((x) => x.open)) throw new Error('仍有未裁定区间。');
        const text = assemble(edited);
        const warning = !text ? '结果为空，将清空文件正文。' : '确认把最终稿写入此文件对？';
        if (
          (await vscode.window.showWarningMessage(
            warning,
            { modal: true, detail: title + '\n将先备份本地和网页原稿。\n' + reviewSummary(edited, restoring) + (transport === 'git' ? '\nGit 推送可能使批注和修订错位或丢失。' : '') },
            '应用结果',
          )) !== '应用结果'
        ) {
          await view.postMessage({ kind: 'error', message: '已取消，草稿保留。' });
          return;
        }
        await apply({ id: r.id, fingerprint: r.fingerprint, text });
        finished = true;
        await unlink(path).catch(() => {});
        panel.dispose();
      })
      .catch(async (err) => {
        await view.postMessage({ kind: 'error', message: String(err) });
      });
  });
  panel.onDidDispose(() => {
    if (panels.get(path)?.panel === panel) panels.delete(path);
    relay.dispose();
  });
  view.html = page(view, uri, 'review', reviewBody);
  return true;
}

const reviewBody = `
  <header class="mast">
    <div class="frame">
      <div class="row title">
        <h1 id="heading">审阅合并</h1><span id="progress" role="status"></span>
      </div>
      <nav class="row" id="nav" aria-label="差异位置">
        <div id="jumps" class="row"></div>
        <div class="row" id="arrows"><button id="nextPending" class="outline">下一处待处理</button>
          <button id="prev" aria-label="上一处差异" title="上一处差异"></button>
          <span id="position"></span>
          <button id="next" aria-label="下一处差异" title="下一处差异"></button>
        </div>
      </nav>
    </div>
  </header>
  <div class="identityBar" role="group" aria-label="文件来源">
    <div class="frame identities">
      <div class="identity local"><strong>本地文件</strong><span id="localPath"></span></div>
      <div class="identity remote"><strong>网页文件</strong><span id="remotePath"></span></div>
    </div>
  </div>
  <main>
    <div class="frame">
      <details hidden id="previous"><summary>原文已变化，查看上次草稿</summary><pre id="old"></pre></details>
      <div class="row batch"><span>批量选择</span><button class="outline" id="allLocal">全部取本地</button><button class="outline" id="allRemote">全部取网页</button><button class="outline" id="allBackup" hidden>全部取备份</button></div><div class="row layout-switch" id="layoutSwitch" hidden><span>差异显示</span><button class="outline" id="compactView" aria-pressed="true">紧凑</button><button class="outline" id="detailedView" aria-pressed="false">详细</button></div><div id="chunks"></div>
      <details hidden id="basis"><summary>查看完整共同旧稿</summary><pre id="source"></pre></details>
      <section id="resultPanel"><h2>合并预览</h2><pre id="result" tabindex="-1"></pre></section>
    </div>
  </main>
  <footer>
    <div class="frame row">
      <span role="status" id="status"></span>
      <div class="row tools"><button id="undo">撤销</button><button id="redo">重做</button><button id="save">保存草稿</button></div>
      <div class="row"><button class="outline" id="preview">预览全文</button><button class="primary" disabled id="apply">应用到两端</button></div>
    </div>
  </footer>`;

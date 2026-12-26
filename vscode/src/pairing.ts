import * as v from 'vscode';
import { page, resources } from './webview';
import { FILE_TYPES, validTypes, type FileType } from '../../src/shared/file-types';

export type Link = { local: string; path: string; documentId: string };
type File = { path: string; documentId: string };
export type PairingData = {
  source: string;
  project: string;
  locals: string[];
  files: File[];
  pairs: Link[];
  excluded: string[];
  filtered: number;
  allowEmpty: boolean;
  canExclude: boolean;
  types?: FileType[];
};
type Selection = { pairs: Link[]; excluded: string[]; types: FileType[] };
const fold = (s: string) => s.normalize('NFC').toLowerCase();

// Webview messages are untrusted. A new relation must refer to exact candidates.
// Only exact original relations may survive after a file disappears or changes ID.
export function validatePairing(data: PairingData, value: unknown): Selection {
  if (!value || typeof value !== 'object') throw Error('配对数据无效。');
  const candidate = value as Partial<Selection>;
  if (!Array.isArray(candidate.pairs) || !Array.isArray(candidate.excluded)) throw Error('配对数据无效。');
  const types = candidate.types ?? data.types ?? [...FILE_TYPES];
  if (!validTypes(types)) throw Error('文件类型设置无效。');
  if (!data.allowEmpty && !candidate.pairs.length) throw Error('请至少保留一对文件。');
  const locals = new Set(data.locals);
  const files = new Set(data.files.map((f) => JSON.stringify([f.path, f.documentId])));
  const originals = new Set(data.pairs.map((p) => JSON.stringify([p.local, p.path, p.documentId])));
  const excludedCandidates = new Set([...data.locals, ...data.excluded, ...data.pairs.map((p) => p.local)]);
  const seenLocal = new Set<string>(), seenPath = new Set<string>(), seenId = new Set<string>();
  const pairs = candidate.pairs.map((p) => {
    if (!p || typeof p.local !== 'string' || typeof p.path !== 'string' || typeof p.documentId !== 'string')
      throw Error('配对数据无效。');
    if (
      !(locals.has(p.local) && files.has(JSON.stringify([p.path, p.documentId]))) &&
      !originals.has(JSON.stringify([p.local, p.path, p.documentId]))
    ) throw Error('文件不在可用候选中，请重新打开配对。');
    const local = fold(p.local), path = fold(p.path), id = fold(p.documentId);
    if (seenLocal.has(local) || seenPath.has(path) || seenId.has(id)) throw Error('文件只能参与一对配对。');
    seenLocal.add(local);
    seenPath.add(path);
    seenId.add(id);
    return { local: p.local, path: p.path, documentId: p.documentId };
  });
  const excluded: string[] = [];
  const seenExcluded = new Set<string>();
  for (const local of candidate.excluded) {
    if (typeof local !== 'string' || !excludedCandidates.has(local)) throw Error('排除文件不在候选中。');
    const key = fold(local);
    if (seenExcluded.has(key) || seenLocal.has(key)) throw Error('排除项与配对冲突。');
    if (!data.canExclude && !data.excluded.includes(local)) throw Error('此连接不支持排除文件。');
    seenExcluded.add(key);
    excluded.push(local);
  }
  return { pairs, excluded, types };
}

export async function pairing(uri: v.Uri, data: PairingData): Promise<Selection | undefined> {
  const panel = v.window.createWebviewPanel(
    'overleafSync.pairing',
    '文件配对',
    v.ViewColumn.Active,
    { ...resources(uri), retainContextWhenHidden: true },
  );
  const view = panel.webview;
  let closed = false, busy = false, resolveResult!: (result: Selection | undefined) => void;
  const result = new Promise<Selection | undefined>((resolve) => { resolveResult = resolve; });
  const finish = (value?: Selection) => {
    if (closed) return;
    closed = true;
    resolveResult(value);
    panel.dispose();
  };
  const listener = view.onDidReceiveMessage(async (message: unknown) => {
    if (closed || !message || typeof message !== 'object') return;
    const msg = message as { kind?: unknown; pairs?: unknown; excluded?: unknown; types?: unknown };
    if (msg.kind === 'ready') {
      await view.postMessage({ kind: 'init', data });
      return;
    }
    if (msg.kind === 'cancel') { finish(); return; }
    if (msg.kind !== 'save' || busy) return;
    busy = true;
    try {
      const selected = validatePairing(data, { pairs: msg.pairs, excluded: msg.excluded, types: msg.types });
      const invalid = selected.pairs.filter((p) =>
        !data.locals.includes(p.local) ||
        !data.files.some((f) => f.path === p.path && f.documentId === p.documentId),
      );
      const replacedInvalid = data.pairs.filter((p) =>
        (!data.locals.includes(p.local) ||
          !data.files.some((f) => f.path === p.path && f.documentId === p.documentId)) &&
        selected.pairs.some((next) =>
          next.local === p.local && (next.path !== p.path || next.documentId !== p.documentId),
        ),
      );
      const action = '保存配对';
      const confirm = await v.window.showWarningMessage(
        selected.pairs.length ? '保存 ' + selected.pairs.length + ' 对文件？' : '暂不配对文本文件？',
        {
          modal: true,
          detail: [
            data.source + ' · ' + data.project,
            ...(!selected.pairs.length
              ? [
                  '本次不设置文本配对，仍可在连接项目后使用文件传输。以后可以随时添加配对。',
                  ...(data.pairs.length
                    ? ['本页原有的 ' + data.pairs.length + ' 对配对将被清空。已保存的配对会被解除，正文和备份保留。已有配对无需清空也能使用文件传输。']
                    : []),
                ]
              : []),
            '启用类型 ' + (selected.types.map((type) => '.' + type).join('、') || '无') + '。未启用类型暂停同步，配对保留。',
            '仅记录文件关系，不写入正文。未配对文件不参与同步。',
            ...(replacedInvalid.length
              ? ['注意：' + replacedInvalid.length + ' 个失效配对已更改，请核对新目标。']
              : []),
            ...replacedInvalid.slice(0, 12).map((old) => {
              const next = selected.pairs.find((p) => p.local === old.local)!;
              return old.local + '：' + old.path + '（' + old.documentId + '） → ' +
                next.path + '（' + next.documentId + '）';
            }),
            ...(replacedInvalid.length > 12 ? ['另有 ' + (replacedInvalid.length - 12) + ' 个失效配对已更改。'] : []),
            ...selected.pairs.slice(0, 12).map((p) =>
              p.local + ' ↔ ' + p.path + (invalid.includes(p) ? '（已失效）' : ''),
            ),
            ...(selected.pairs.length > 12 ? ['另有 ' + (selected.pairs.length - 12) + ' 对。'] : []),
          ].join('\n'),
        },
        action,
      );
      if (closed) return;
      if (confirm === action) finish(selected);
      else await view.postMessage({ kind: 'notice', message: '已取消保存，可继续调整。' });
    } catch (error) {
      if (!closed) await view.postMessage({ kind: 'notice', message: error instanceof Error ? error.message : '配对无效。' });
    } finally { busy = false; }
  });
  panel.onDidDispose(() => {
    listener.dispose();
    if (!closed) { closed = true; resolveResult(undefined); }
  });
  view.html = page(view, uri, 'pairing', pairingBody);
  return result;
}

export const pairingBody = `
  <header class="mast"><div class="frame">
    <div class="eyebrow">OVERLEAF FILE SYNC</div>
    <div class="heading"><div><h1>文件配对</h1><p id="project"></p></div><div id="summary" aria-live="polite"></div></div>
    <p class="lede">核对本地文件与网页文件的对应关系。可以添加、解除或调整配对。</p>
    <p id="empty-hint" class="empty-hint" hidden>文件传输不需要文本配对。首次连接只想传文件时，如下方有推荐配对，可先点「清空配对」，再点「保存配对」。已有的文本配对无需清空，也能使用文件传输。</p>
  </div></header>
  <main><div class="frame">
    <fieldset id="types"><legend>参与同步的文件类型</legend>
      <label><input type="checkbox" value="tex"> .tex</label>
      <label><input type="checkbox" value="bib"> .bib</label>
      <label><input type="checkbox" value="md"> .md</label>
      <label><input type="checkbox" value="txt"> .txt</label>
      <label><input type="checkbox" value="cls"> .cls</label>
      <button type="button" id="typesAll">全选</button>
      <button type="button" id="typesTex">仅 LaTeX 正文</button>
      <p>取消勾选将暂停该类型，保留已建立的文件配对。</p>
    </fieldset>
    <div class="toolbar">
      <label class="search"><span>搜索文件</span><input id="search" type="search" placeholder="输入文件名或路径"></label>
      <label class="filter"><span>查看</span><select id="filter"><option value="all">全部文件</option><option value="paired">已配对</option><option value="free">未配对</option><option value="issue">失效配对</option><option value="excluded">已排除</option></select></label>
      <div class="recommend"><button id="path">按相对路径补配</button><button id="name">按唯一同名补配</button></div>
    </div>
    <div class="hint" id="filtered"></div>
    <section id="pairs-section"><div class="section-heading"><div><h2>已配对 <span id="pair-count" class="count"></span></h2><p>解除后可以重新选择，失效项请核对文件 ID。</p></div><button id="clear" class="quiet">清空配对</button></div>
      <div class="pair-head"><span>本地文件</span><span></span><span>网页文件</span><span></span></div><div id="pairs"></div>
    </section>
    <section id="available-section"><div class="section-heading"><div><h2>添加配对</h2><p>分别选择两侧文件，再点击「配对所选文件」</p></div><button id="link" class="primary" disabled>配对所选文件</button></div>
      <div class="available"><div class="column local"><div class="column-title"><span class="dot"></span><strong>本地</strong><span id="local-count"></span></div><div id="locals"></div></div>
      <div class="column remote"><div class="column-title"><span class="dot"></span><strong>网页</strong><span id="remote-count"></span></div><div id="remotes"></div></div></div>
      <div class="selection"><span id="selected">尚未选择文件</span><button id="unselect" class="quiet">清除选择</button></div>
    </section>
    <section id="excluded-section" hidden><div class="section-heading"><div><h2>已排除 <span id="excluded-count" class="count"></span></h2><p>恢复后可重新参与推荐或手动配对</p></div></div><div id="excluded"></div></section>
    <p id="notice" role="status"></p>
  </div></main>
  <footer><div class="frame footer-row"><div class="footnote"><strong>只保存文件关系</strong><span>正文不会在此处修改，同步由你另行决定。</span></div><div class="actions"><button id="cancel">取消</button><button id="save" class="primary">保存配对</button></div></div></footer>`;

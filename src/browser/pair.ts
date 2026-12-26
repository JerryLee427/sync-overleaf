import { ProjectTab } from './project';
import { AssetTab } from './assets';
import type { EditorRequest, RemoteFile } from './protocol';
import { diagnosticLines, type Flags } from './checks';
import { download } from './download';
import { siteLabel, THIRD_PARTY_SITE, BROWSER_SUPPORT, THIRD_PARTY_WARNING } from './site-label';
import {
  project,
  CLOUD,
  allowedSite,
  SOCKET_PATH,
  validPage,
  samePage,
  uuid,
  transcript,
  MAX_FRAME,
  type Page,
  type Request,
  type Outcome,
  type Scope,
} from './protocol';
import type { editorAction } from './editor';
import { validateTextChanges } from '../page-bridge/controller';

const form = document.querySelector('form')!;
const code = document.querySelector<HTMLInputElement>('#code')!;
const scopeInputs = [...document.querySelectorAll<HTMLInputElement>('input[name="scope"]')];
const connectButton = form.querySelector<HTMLButtonElement>('button')!;
function updateConnectLabel() {
  connectButton.textContent = scopeInputs.find((input) => input.checked)?.value === 'single'
    ? '连接当前文件'
    : '连接整个项目';
}
scopeInputs.forEach((input) => input.addEventListener('change', updateConnectLabel));
updateConnectLabel();
const stop = document.querySelector('#stop') as HTMLButtonElement;
const status = document.querySelector<HTMLElement>('#status')!;
function identity(p: Page) {
  const doc = document.querySelector('#doc')!;
  doc.replaceChildren();
  for (const [label, value, tag] of [
    ['站点', boundSite === CLOUD ? siteLabel(boundSite) : THIRD_PARTY_SITE, 'code'],
    ['项目 ID', p.projectId, 'code'],
    ['源文件', p.path || '名称待核实', 'strong'],
    ['文档 ID', p.documentId || '待核实', 'code'],
  ] as const) {
    const key = document.createElement('span'),
      item = document.createElement(tag);
    key.textContent = label;
    item.textContent = value;
    doc.append(key, item);
  }
}
function note(message: string, tone = '') {
  status.textContent = message;
  status.dataset.tone = tone;
}
const tabId = Number(location.hash.slice(1));
const fail = () => Error('请刷新当前项目页，打开要同步的文本文件，再在 VS Code 重新连接。');
let bound: Page;
let boundSite = '';
let target: chrome.scripting.InjectionTarget;
let connection: WebSocket | undefined;
let connecting = false;

let session: ProjectTab | undefined;
let assets: AssetTab | undefined;
async function invoke(req: EditorRequest) {
  session?.ensure();
  const [result] = await chrome.scripting.executeScript({
    target,
    world: 'MAIN',
    args: [{ ...req, ...(session?.guard !== undefined ? { guard: session.guard } : {}) }],
    func: (request: EditorRequest) =>
      (window as unknown as { __overleafSyncEditorV1: typeof editorAction }).__overleafSyncEditorV1(request),
  });
  return result?.result;
}
let facts: Partial<Flags> = {};
const resultLabel = document.querySelector<HTMLElement>('#result')!;
const checks = document.querySelector('#checks')!;
const refresh = document.querySelector('#refresh') as HTMLButtonElement;
const copy = document.querySelector('#copy') as HTMLButtonElement;
function report(p: Page, flags: Partial<Flags>, reason: string, match: boolean) {
  const access = p.blocked && !p.pullOnly ? '仅预览' : p.pullOnly ? '仅可拉取' : '可双向';
  resultLabel.dataset.tone = match && !p.blocked ? 'good' : reason.includes('正在') ? '' : 'bad';
  resultLabel.textContent = reason + ' · ' + (match ? access : '仅预览');
  checks.textContent = diagnosticLines(flags);
  copy.textContent = '复制脱敏诊断';
}
copy.onclick = async () => {
  try {
    const nav = document.querySelector('#navigation')!.textContent;
    const failure = document.querySelector('#failure')!.textContent;
    await navigator.clipboard.writeText(
      [resultLabel.textContent, checks.textContent, nav, failure !== nav ? failure : '']
        .filter(Boolean)
        .join('\n'),
    );
    copy.textContent = '已复制';
  } catch {
    copy.textContent = '请手动选择诊断文字复制';
  }
};
async function serverRead(first: Page) {
  const [check] = await chrome.scripting.executeScript({
    target,
    world: 'ISOLATED',
    func: download,
    args: [first, boundSite],
  });
  return check?.result ?? { server: 'unavailable' as const, reason: '隔离脚本未返回检查结果' };
}
async function diagnose() {
  refresh.disabled = true;
  try {
    const first = await current();
    report(first, facts, '正在下载服务器副本…', false);
    const receipt = await serverRead(first);
    const fresh = await current();
    if (!samePage(first, fresh)) report(fresh, facts, '读取期间编辑器状态变化，请重查', false);
    else report(fresh, facts, receipt.reason, receipt.server === 'match');
    if (!connection)
      note(
        fresh.blocked
          ? (fresh.pullOnly ? '网页禁止写入 · ' : '仅预览 · ') + fresh.blocked
          : '请核对项目 ID 和文件名。',
        fresh.blocked ? 'bad' : '',
      );
  } catch {
    checks.textContent = diagnosticLines(facts);
    resultLabel.dataset.tone = 'bad';
    resultLabel.textContent = '无法读取当前编辑器。请刷新项目页，在 VS Code 重新连接。';
  } finally {
    refresh.disabled = false;
  }
}
refresh.onclick = () => void diagnose();
async function current(opened?: RemoteFile, rescan = false) {
  const p = await invoke({ kind: 'read' });
  if (
    !p ||
    typeof p === 'string' ||
    !validPage(p) ||
    p.projectId !== bound.projectId ||
    (!rescan &&
      (p.documentId !== (opened ?? bound).documentId ||
        p.path !== (opened ?? bound).path ||
        (!opened && p.editorEpoch !== bound.editorEpoch)))
  )
    throw fail();
  // Copy only allowed fields. The page cannot supply server evidence.
  if (opened || rescan) {
    bound = { ...p, text: '' };
    identity(p);
  }
  facts = p.flags ?? {};
  const { projectId, documentId, path, editorEpoch, generation, blocked, text } = p;
  return {
    projectId,
    documentId,
    path,
    editorEpoch,
    generation,
    blocked,
    text,
    pullOnly: p.pullOnly === true,
  };
}
// A verified read authorizes only the immediately following request. VS Code
// checks disk and dirty buffers after that read. Do not introduce another
// network round trip between those local checks and the synchronous dispatch.
let checked: { page: Page; ws: WebSocket; time: number } | undefined;
async function handle(req: Request, ws: WebSocket): Promise<Outcome> {
  const prior = checked;
  checked = undefined;
  if (req.kind.startsWith('asset-')) {
    if (!assets) assets = new AssetTab(target, boundSite, bound.projectId);
    return assets.handle(req as import('./protocol').AssetRequest);
  }
  if (req.kind !== 'apply' && req.kind !== 'read') {
    if (req.kind === 'catalog' && !session) session = new ProjectTab(target, bound.projectId, boundSite, current);
    if (!session) throw fail();
    return session.handle(req as import('./protocol').ProjectRequest);
  }
  if (session && session.guard === undefined) throw fail();
  if (session) await session.verify(bound);
  const first = await current();
  if (
    req.kind === 'apply' &&
    (first.blocked || !samePage(first, req.before) || !validateTextChanges(first.text, req.patch).ok)
  )
    return { kind: 'stale' };
  if (req.kind === 'read') {
    const { server, reason } = await serverRead(first);
    const fresh = await current();
    if (session && (!samePage(first, fresh) || server !== 'match' || (fresh.blocked && !fresh.pullOnly))) {
      session.log.stage = '独立回读';
      session.log.record(
        !samePage(first, fresh) ? 'readback' : server !== 'match' ? 'save' : 'blocked',
        false,
      );
    }
    report(
      fresh,
      facts,
      samePage(first, fresh) ? reason : '编辑器已变化，请重新检查',
      samePage(first, fresh) && server === 'match',
    );
    if (!samePage(first, fresh)) return { kind: 'page', snapshot: { ...fresh, server: 'unavailable' } };
    if (server === 'match' && !fresh.blocked) checked = { page: fresh, ws, time: performance.now() };
    return { kind: 'page', snapshot: { ...fresh, server } };
  }
  if (
    !prior ||
    prior.ws !== ws ||
    performance.now() - prior.time > 3000 ||
    !samePage(first, prior.page) ||
    connection !== ws ||
    ws.readyState !== WebSocket.OPEN
  )
    return { kind: 'stale' };
  // Last comparison and dispatch run synchronously together in MAIN.
  const result = await invoke(req);
  return { kind: result === 'submitted' || result === 'stale' ? result : 'uncertain' };
}
async function init() {
  try {
    const [top] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: () => location.href,
    });
    if (!top?.documentId || !top.result) throw fail();
    const projectId = project(top.result);
    const site = new URL(top.result).origin;
    if (!allowedSite(site)) throw fail();
    target = { tabId, documentIds: [top.documentId] };
    const p = await invoke({ kind: 'read' });
    if (!p || typeof p === 'string' || !validPage(p) || p.projectId !== projectId) throw fail();
    boundSite = site;
    bound = { ...p, text: '' };
    const warning = document.querySelector<HTMLElement>('#experimental')!;
    warning.textContent = site === CLOUD
      ? 'Overleaf 官网连接为实验功能，请先使用测试项目并确认文件内容。'
      : THIRD_PARTY_WARNING + '请核对项目 ID 和文件名。';
    warning.hidden = false;
    identity(p);
    note(
      p.blocked ? (p.pullOnly ? '网页禁止写入 · ' : '仅预览 · ') + p.blocked : '请核对项目 ID 和文件名。',
      p.blocked ? 'bad' : '',
    );
    form.hidden = false;
    await diagnose();
  } catch {
    document.querySelector('#doc')!.textContent = '';
    note(
      BROWSER_SUPPORT + THIRD_PARTY_WARNING + '请刷新当前项目页，打开源代码文件，再在 VS Code 重新连接。' +
        '若要使用其他第三方站点，请为目标站点重新打包 Chrome 和 VS Code 两端。',
      'bad',
    );
  }
}
async function connect(port: number, token: string) {
  if (connection || connecting || !allowedSite(boundSite)) return;
  const selected = scopeInputs.find((input) => input.checked)?.value;
  if (selected !== 'single' && selected !== 'project') {
    note('请选择连接范围。', 'bad');
    return;
  }
  const scope: Scope = selected;
  scopeInputs.forEach((input) => { input.disabled = true; });
  connecting = true;
  try {
    await current();
  } catch {
    note('项目页或文件已切换。请回到项目页，重新点击扩展并在 VS Code 重新连接。', 'bad');
    connecting = false;
    scopeInputs.forEach((input) => { input.disabled = false; });
    return;
  }
  connecting = false;
  const ws = new WebSocket('ws://127.0.0.1:' + port + SOCKET_PATH);
  connection = ws;
  form.hidden = true;
  stop.hidden = false;
  note('正在验证 VS Code…');
  const b = crypto.randomUUID();
  let stage = 'hello',
    a = '',
    busy = false;
  let outdated = false;
  let scopeMismatch = '';
  const timer = setTimeout(() => ws.close(), 9000);
  const data = (s: string) => new TextEncoder().encode(s);
  ws.onmessage = async (event) => {
    try {
      if (typeof event.data !== 'string' || event.data.length > MAX_FRAME || busy) throw fail();
      busy = true;
      const msg = JSON.parse(event.data);
      if (stage !== 'ready') {
        const key = await crypto.subtle.importKey(
          'raw',
          data(token),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign', 'verify'],
        );
        if (stage === 'hello' && uuid(msg.hello)) {
          if (msg.version !== 6) {
            outdated = true;
            throw fail();
          }
          if (!Array.isArray(msg.allowedScopes) || !msg.allowedScopes.length ||
              msg.allowedScopes.some((value: unknown) => value !== 'project' && value !== 'single')) throw fail();
          if (!msg.allowedScopes.includes(scope)) {
            scopeMismatch = msg.allowedScopes.length === 1 && msg.allowedScopes[0] === 'single'
              ? '此配对码仅允许连接当前文件。请改选「仅当前文件」，重新粘贴配对码并连接。'
              : '此配对码仅允许连接整个项目。请改选「整个项目」，重新粘贴配对码并连接。';
            throw fail();
          }
          a = msg.hello;
          const mac = await crypto.subtle.sign('HMAC', key, data(transcript('chrome', a, b, boundSite, scope)));
          stage = 'proof';
          ws.send(JSON.stringify({ b, site: boundSite, scope, proof: btoa(String.fromCharCode(...new Uint8Array(mac))) }));
        } else if (
          stage === 'proof' &&
          typeof msg.proof === 'string' &&
          (await crypto.subtle.verify(
            'HMAC',
            key,
            Uint8Array.from(atob(msg.proof), (c) => c.charCodeAt(0)),
            data(transcript('code', a, b, boundSite, scope)),
          ))
        ) {
          clearTimeout(timer);
          token = '';
          stage = 'ready';
          note(scope === 'project'
            ? '已连接 · 整个项目。请保留这两个标签页，回到 VS Code 查看差异。'
            : '已连接 · 仅当前文件。请保留这两个标签页，回到 VS Code 选择或核对本地文本文件。', 'good');
          ws.send(JSON.stringify({ ready: b, version: 6 }));
        } else throw fail();
      } else {
        if (
          !uuid(msg.id) ||
          !(scope === 'single' ? ['read', 'apply'] : ['read', 'apply', 'catalog', 'begin', 'focus', 'finish', 'fetch',
            'asset-list', 'asset-open', 'asset-read', 'asset-start', 'asset-chunk', 'asset-commit', 'asset-close']).includes(msg.request?.kind)
        )
          throw fail();
        const result = await handle(msg.request, ws);
        ws.send(JSON.stringify({ id: msg.id, result }));
      }
    } catch {
      ws.close();
    } finally {
      busy = false;
    }
  };
  ws.onclose = () => {
    clearTimeout(timer);
    connection = undefined;
    session = undefined;
    assets = undefined;
    checked = undefined;
    note(
      scopeMismatch || (outdated
        ? '请将 VS Code 插件与 Chrome 扩展同时更新至 0.8.2。'
        : stage === 'ready'
          ? '连接已断开，请在 VS Code 重新连接并检查。'
          : '连接失败，请在 VS Code 重新生成配对码。若仍无法连接，可在「管理绑定」选择重新开始。'),
      'bad',
    );
    stop.hidden = true;
    scopeInputs.forEach((input) => { input.disabled = false; });
    form.hidden = false;
  };
}
form.onsubmit = (event) => {
  event.preventDefault();
  const parts = /^OL1-(\d{1,5})-([a-f0-9]{64})$/.exec(code.value.trim());
  code.value = '';
  if (!parts || Number(parts[1]) < 1024 || Number(parts[1]) > 65535 || connection || connecting) {
    note('配对码格式不正确。', 'bad');
    return;
  }
  void connect(Number(parts[1]), parts[2]!);
};
stop.onclick = () => connection?.close();
chrome.tabs.onRemoved.addListener((id) => {
  if (id === tabId) connection?.close();
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === tabId && change.status === 'loading') connection?.close();
});
void init();

chrome.tabs.onActivated.addListener(() => { session?.changed(); assets?.changed(); });

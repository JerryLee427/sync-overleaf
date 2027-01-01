import { CLOUD, type Scope } from './protocol';
import { siteLabel, THIRD_PARTY_SITE, THIRD_PARTY_WARNING } from './site-label';
import { PANEL, type PanelCommand, type PanelState } from './connection-view';

function byId<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}
const form = byId<HTMLFormElement>('connect-form');
const choices = byId<HTMLSelectElement>('workspace');
const scopes = [...form.querySelectorAll<HTMLInputElement>('input[name="scope"]')];
const connect = byId<HTMLButtonElement>('connect');
const discover = byId<HTMLButtonElement>('discover');
const stop = byId<HTMLButtonElement>('stop');
const confirm = byId<HTMLButtonElement>('confirm');
const cancel = byId<HTMLButtonElement>('cancel');
const refresh = byId<HTMLButtonElement>('refresh');
const copy = byId<HTMLButtonElement>('copy');
let port: chrome.runtime.Port;
let state: PanelState | undefined;
let windowList = '';
let currentIdentity = '';
let lastDiagnostic = '';

function send(command: PanelCommand) {
  try { port.postMessage(command); } catch { /* The page reconnects after worker suspension. */ }
}
function render(next: PanelState) {
  state = next;
  const { identity, diagnostic, navigation, connecting, connected, asked } = next;
  byId('status').textContent = next.status;
  byId('status').dataset.tone = next.tone;
  const identityKey = JSON.stringify(identity);
  if (currentIdentity !== identityKey) {
    currentIdentity = identityKey;
    byId('doc').replaceChildren();
    if (identity) {
      const { site, projectId, path, documentId } = identity;
      for (const [label, value, tag] of [
        ['站点', site === CLOUD ? siteLabel(site) : THIRD_PARTY_SITE, 'code'],
        ['项目 ID', projectId, 'code'],
        ['源文件', path || '名称待核实', 'strong'],
        ['文档 ID', documentId || '待核实', 'code'],
      ] as const) {
        const key = document.createElement('span');
        const item = document.createElement(tag);
        key.textContent = label;
        item.textContent = value;
        byId('doc').append(key, item);
      }
      byId('experimental').textContent = site === CLOUD
        ? 'Overleaf 官网连接为实验功能，请先使用测试项目并确认文件内容。'
        : THIRD_PARTY_WARNING + '请核对项目 ID 和文件名。';
    }
    byId('experimental').hidden = !identity;
  }
  const newList = JSON.stringify(next.windows);
  if (newList !== windowList) {
    windowList = newList;
    choices.replaceChildren(new Option('请选择窗口', ''));
    next.windows.forEach(({ label, id }, index) => {
      choices.append(new Option(label + (next.windows.filter(w => w.label === label).length > 1 ? ' · 窗口 ' + (index + 1) : ''), id));
    });
  }
  const selected = next.windows.find(w => w.id === next.window);
  choices.value = selected?.id ?? '';
  choices.disabled = asked || connected || (!!selected && next.windows.length < 2);
  for (const input of scopes) {
    input.checked = input.value === next.scope;
    input.disabled = connected || asked || !selected?.scopes.includes(input.value as Scope);
  }
  form.hidden = !identity || !next.windows.length || connected;
  connect.hidden = !selected || connecting || connected || next.status.startsWith('连接请求已停止');
  connect.textContent = selected?.paused ? '重新连接' : next.scope === 'single' ? '连接当前文件' : '连接整个项目';
  const offerConfirmation = next.confirming !== undefined && !asked;
  confirm.hidden = !offerConfirmation;
  cancel.hidden = !connecting;
  byId('comparison').hidden = !offerConfirmation;
  byId('sas').textContent = next.confirming?.sas ?? '';
  byId('compare-hint').textContent = next.confirming?.sas ? '请核对 VS Code 侧栏显示的标识。' : '请核对要连接的 VS Code 窗口。';
  stop.hidden = !connected;
  discover.hidden = connecting || connected || !identity;
  byId('help').hidden = discover.hidden || next.windows.length > 0;
  const diagnosticKey = JSON.stringify(diagnostic);
  if (diagnosticKey !== lastDiagnostic) {
    lastDiagnostic = diagnosticKey;
    byId('result').textContent = diagnostic?.result ?? '等待读取';
    byId('result').dataset.tone = diagnostic?.tone ?? '';
    byId('checks').textContent = diagnostic?.checks ?? '';
    copy.textContent = '复制脱敏诊断';
  }
  refresh.disabled = !identity || diagnostic?.result.includes('正在下载') === true;
  byId('navigation').textContent = navigation?.navigation ?? '暂无切换';
  byId('failure').textContent = navigation?.failure?.text ?? '';
  byId('failureTitle').textContent = navigation?.failure?.title ?? '';
  byId('failureBox').hidden = !navigation?.failure;
}
function watch() {
  port = chrome.runtime.connect({ name: PANEL });
  port.onMessage.addListener(render);
  port.onDisconnect.addListener(() => {
    // Reading lastError marks an unavailable worker as handled. Retry from the
    // current extension page without restoring any prior authorization prompt.
    const reason = chrome.runtime.lastError;
    byId('status').textContent = reason ? '暂未连接扩展后台，正在重试…' : '正在重新读取连接状态…';
    confirm.hidden = true;
    stop.hidden = true;
    setTimeout(watch, 1000);
  });
}
function select() {
  const scope = scopes.find(i => i.checked)?.value;
  if (scope !== 'project' && scope !== 'single') return;
  confirm.hidden = true;
  if (state) delete state.confirming;
  byId('comparison').hidden = true;
  byId('sas').textContent = '';
  send({ kind: 'select', scope, ...(choices.value ? { window: choices.value } : {}) });
}
choices.onchange = select;
for (const scope of scopes) scope.onchange = select;
form.onsubmit = event => {
  event.preventDefault();
  if (state?.window) send({ kind: 'connect', window: state.window });
};
discover.onclick = () => send({ kind: 'discover' });
stop.onclick = () => send({ kind: 'disconnect' });
confirm.onclick = () => {
  if (state?.confirming === undefined) return;
  send({ kind: 'confirm', id: state.confirming.id });
};
cancel.onclick = () => send({ kind: 'cancel' });
refresh.onclick = () => send({ kind: 'diagnose' });
copy.onclick = async () => {
  try {
    const { diagnostic, navigation } = state ?? {};
    const nav = navigation?.navigation;
    const failure = navigation?.failure?.text;
    await navigator.clipboard.writeText(
      [diagnostic?.result, diagnostic?.checks, nav, failure !== nav ? failure : ''].filter(Boolean).join('\n'),
    );
    copy.textContent = '已复制';
  } catch {
    copy.textContent = '请手动选择诊断文字复制';
  }
};
watch();

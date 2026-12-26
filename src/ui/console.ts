import { createLocalAdapter, selectLocalRoot, type LocalAdapter, type LocalWatch } from '../adapters/local';
import { compareProjectRoots, createIgnoreMatcher, DEFAULT_IGNORE_RULES } from '../core';
import { isCapabilities } from '../adapters/overleaf';
import { parseProjectUrl } from '../background';
import { openSyncRepository } from '../storage';
import type { ConnectionMode, IgnoreConfig, OverleafCapabilities, Result } from '../shared/contracts';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing console element ${id}`);
  return found as T;
}
const setText = (id: string, value: string) => { element(id).textContent = value; };
const button = (id: string) => element<HTMLButtonElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const errorText = (result: { error: { code: string; message: string; path?: string } }) => `${result.error.code} · ${result.error.path ? result.error.path + ' · ' : ''}${result.error.message}`;
const capabilityNames: Record<keyof OverleafCapabilities, string> = {
  readActiveText: '读取当前文本', applyActiveText: '局部文本写入', confirmSaved: '服务器保存确认',
  listProjectFiles: '云端文件树', readBinary: '二进制读取', writeBinary: '二进制写入',
};
const stateNames = { supported: '支持', unsupported: '不支持', unverified: '待验证' };
let adapter: LocalAdapter | undefined;
let watch: LocalWatch | undefined;
let scanController: AbortController | undefined;
let directoryEpoch = 0;
let selectedTabs = new Map<number, { origin: string; projectId: string }>();
function ignoreConfig(): IgnoreConfig {
  return { useDefaults: select('ignore-mode').value === 'defaults', rules: element<HTMLTextAreaElement>('ignore-rules').value.split(/\r?\n/) };
}
function updateRootComparison(): void {
  const title = element<HTMLInputElement>('project-title').value;
  if (!adapter || !title) { setText('root-comparison', '等待本地目录与项目标题'); return; }
  const result = compareProjectRoots(adapter.rootName, title, select('mode').value as ConnectionMode);
  setText('root-comparison', result.ok ? `${result.value.matches ? '根名称预检通过' : '严格模式根名称不一致'} · 内部路径仍须完全一致。此结果不构成连接核验。` : errorText(result));
}
function row(path: string, scope: string, size = '—', digest = '—'): void {
  const tr = document.createElement('tr');
  for (const value of [path, scope, size, digest]) { const td = document.createElement('td'); td.textContent = value; tr.append(td); }
  element('files').append(tr);
}
async function scan(): Promise<void> {
  if (!adapter || scanController) return;
  const currentAdapter = adapter;
  const currentEpoch = directoryEpoch;
  const abort = new AbortController();
  scanController = abort;
  for (const id of ['choose-root', 'scan', 'preview-scope']) button(id).disabled = true;
  button('stop-scan').disabled = false;
  setText('status', '核验中 · 正在只读扫描本地已保存文件');
  setText('scan-counts', '扫描中 · 不可读数量尚未确定');
  element('files').replaceChildren();
  let included = 0, excluded = 0, unreadable = 0;
  try {
    const matcher = createIgnoreMatcher(ignoreConfig());
    if (!matcher.ok) { setText('status', errorText(matcher)); return; }
    const tree = await currentAdapter.listTree({ signal: abort.signal, include(entry) {
      const matched = matcher.value.ignores(entry.path, entry.kind === 'directory');
      if (!matched.ok) throw new Error(matched.error.message);
      if (matched.value) { excluded++; row(entry.path, entry.kind === 'directory' ? '排除目录（不遍历子项）' : '排除'); }
      return !matched.value;
    } });
    if (currentEpoch !== directoryEpoch) return;
    if (!tree.ok) { setText('status', errorText(tree)); setText('scan-counts', `扫描未完成 · 已排除 ${excluded} · 不可读/总数未知`); return; }
    for (const entry of tree.value) {
      if (abort.signal.aborted) break;
      if (entry.kind !== 'file') continue;
      included++;
      const snapshot = await currentAdapter.readFile(entry.path, { signal: abort.signal });
      if (currentEpoch !== directoryEpoch) return;
      if (snapshot.ok) row(entry.path, '纳入', String(snapshot.value.size), snapshot.value.sha256);
      else { unreadable++; row(entry.path, '不可读', String(entry.size ?? '—'), errorText(snapshot)); }
      if (included % 20 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    setText('scan-counts', `纳入 ${included} · 排除 ${excluded} 个路径 · 不可读 ${unreadable}${abort.signal.aborted ? ' · 已取消，清单不完整' : ''}。排除目录的子项未枚举。`);
    setText('status', abort.signal.aborted ? '暂停 · 扫描已取消，需要重新核验' : unreadable ? '本地扫描存在不可读文件 · 未连接' : '本地只读扫描完成 · 未连接，等待云端能力验证');
  } catch { setText('status', '扫描失败 · 清单不完整，需要重新核验'); setText('scan-counts', '总数及不可读数未知'); }
  finally {
    scanController = undefined;
    for (const id of ['choose-root', 'scan', 'preview-scope']) button(id).disabled = !adapter && id !== 'choose-root';
    button('stop-scan').disabled = true;
  }
}
async function chooseRoot(): Promise<void> {
  // Directory picker is invoked before any unrelated await to preserve the click activation.
  const chosen = await selectLocalRoot();
  if (!chosen.ok) { setText('status', errorText(chosen)); return; }
  scanController?.abort(); watch?.dispose(); adapter?.dispose(); directoryEpoch++;
  adapter = createLocalAdapter(chosen.value);
  setText('local-summary', `本地根：${adapter.rootName} · 句柄仅留在当前控制台，尚未保存有效绑定。单文件读取上限 100 MiB，目录上限 10,000 条目。`);
  updateRootComparison();
  const watched = await adapter.watch((event) => {
    if (!event.ok) { setText('watch-summary', `变化检测失败：${errorText(event)}。请重新授权/选择目录后扫描。`); return; }
    setText('watch-summary', `${event.value.source === 'observer' ? '观察器' : '轮询/恢复'}发现需复核 · 点击重新扫描。事件不是内容一致性证明。`);
  });
  if (watched.ok) { watch = watched.value; setText('watch-summary', `变化检测：${watch.mode === 'observer' ? 'FileSystemObserver' : '轮询退化（前台 5 秒 / 后台 30 秒）'} · 关闭/冻结控制台会中止或延迟检测。`); }
  else setText('watch-summary', errorText(watched));
  await scan();
}
async function refreshTabs(): Promise<void> {
  const dropdown = select('project-tab'); dropdown.replaceChildren(); selectedTabs = new Map();
  const blank = document.createElement('option'); blank.value = ''; blank.textContent = '选择一个已打开的 Overleaf 项目'; dropdown.append(blank);
  try {
    for (const tab of await chrome.tabs.query({ url: ['https://www.overleaf.com/project/*', 'https://overleaf.com/project/*'] })) {
      const project = parseProjectUrl(tab.url);
      if (!project || tab.id === undefined) continue;
      selectedTabs.set(tab.id, project);
      const option = document.createElement('option'); option.value = String(tab.id); option.textContent = `${tab.title ?? 'Overleaf'} · ${project.projectId}`; dropdown.append(option);
    }
    setText('cloud-summary', selectedTabs.size ? '选择项目标签页并进行只读能力诊断。标签页标题不能证明文档身份。' : '未发现已打开的 Overleaf 项目页。请打开项目，加载扩展后刷新该页。');
  } catch { setText('cloud-summary', '无法读取获授权的 Overleaf 标签页清单。'); }
  button('diagnose').disabled = true;
}
async function diagnose(): Promise<void> {
  const tabId = Number(select('project-tab').value);
  const project = selectedTabs.get(tabId);
  if (!project) return;
  button('diagnose').disabled = true;
  element('capabilities').replaceChildren();
  setText('cloud-summary', '正在诊断当前项目的桥接能力…');
  try {
    const response: Result<Result<unknown>> = await chrome.runtime.sendMessage({ type: 'platform:diagnose', protocolVersion: 1, requestId: crypto.randomUUID(), tabId, projectId: project.projectId });
    if (!response?.ok) { setText('cloud-summary', response?.error ? errorText(response) : '诊断返回未知状态。'); return; }
    if (!response.value.ok) { setText('cloud-summary', errorText(response.value)); return; }
    if (!isCapabilities(response.value.value)) { setText('cloud-summary', '能力响应格式未知，保持停止写入。'); return; }
    for (const name of Object.keys(capabilityNames) as (keyof OverleafCapabilities)[]) {
      const capability = response.value.value[name];
      const entry = document.createElement('div'); entry.className = 'capability'; entry.textContent = `${capabilityNames[name]} · ${stateNames[capability.state]} · ${capability.reason}`; element('capabilities').append(entry);
    }
    setText('cloud-summary', `项目 ${project.projectId} · 诊断完成。此结果不证明服务器保存、整项目同步或内容一致，写入保持禁用。`);
  } catch { setText('cloud-summary', '诊断中断或页面桥接未就绪。刷新项目页后重试；保持停止写入。'); }
  finally { button('diagnose').disabled = !select('project-tab').value; }
}
async function inspectRecovery(): Promise<void> {
  const opened = await openSyncRepository();
  if (!opened.ok) { setText('recovery-summary', `存储恢复检查失败：${errorText(opened)}。保持未连接。`); return; }
  const repo = opened.value;
  try {
    const bindings = await repo.listBindings();
    const operations = await repo.listRecoverableOperations();
    if (!bindings.ok || !operations.ok) { setText('recovery-summary', '无法检查历史绑定与任务，保持停止写入。'); return; }
    setText('recovery-summary', `历史绑定 ${bindings.value.length} · 待恢复任务 ${operations.value.length}。当前原型仅列出恢复需求，恢复写入尚未接通；空数据库不代表已连接。`);
  } finally { repo.close(); }
}
export function mountConsole(): void {
  setText('default-rules', DEFAULT_IGNORE_RULES.join('\n'));
  button('choose-root').addEventListener('click', () => { void chooseRoot(); });
  button('scan').addEventListener('click', () => { void scan(); });
  button('preview-scope').addEventListener('click', () => { void scan(); });
  button('stop-scan').addEventListener('click', () => scanController?.abort());
  select('mode').addEventListener('change', updateRootComparison);
  element('project-title').addEventListener('input', updateRootComparison);
  button('refresh-tabs').addEventListener('click', () => { void refreshTabs(); });
  select('project-tab').addEventListener('change', () => { button('diagnose').disabled = !select('project-tab').value; element('capabilities').replaceChildren(); });
  button('diagnose').addEventListener('click', () => { void diagnose(); });
  element('import-ignore').addEventListener('change', () => {
    const file = element<HTMLInputElement>('import-ignore').files?.[0];
    if (!file) return;
    if (file.size > 64 * 1024) { setText('status', '忽略规则文件超过 64 KiB 上限。'); return; }
    void file.text().then((text) => { element<HTMLTextAreaElement>('ignore-rules').value = text; select('ignore-mode').value = 'custom'; setText('status', '规则已导入为完全自定义；需点击应用规则并重新扫描。'); });
  });
  button('export-ignore').addEventListener('click', () => {
    const matcher = createIgnoreMatcher(ignoreConfig()); if (!matcher.ok) { setText('status', errorText(matcher)); return; }
    const url = URL.createObjectURL(new Blob([matcher.value.rules.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = '.overleaf-syncignore'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  window.addEventListener('pagehide', () => { scanController?.abort(); watch?.dispose(); adapter?.dispose(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && adapter) setText('watch-summary', '控制台恢复可见 · 必须重新扫描核验，不假定期间无变更。'); });
  void refreshTabs(); void inspectRecovery();
}

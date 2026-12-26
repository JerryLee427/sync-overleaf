import { node } from './ui.js';
import { siteLabel } from '../../src/browser/site-label';

const api = acquireVsCodeApi(), $ = (id) => document.getElementById(id);
const send = (kind, fields = {}) => api.postMessage({ kind, ...fields });
const size = (n) => typeof n !== 'number' ? '大小未知' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const last = (path) => path.split(/[\\/]/).pop() || path;
const fold = (s) => String(s || '').toLocaleLowerCase();
const make = (parent, tag, cls, text) => node(parent, tag, cls, text);
const act = (parent, title, fn, cls = 'outline') => {
  const b = make(parent, 'button', cls, title); b.type = 'button'; b.addEventListener('click', fn); return b;
};
let state, remoteSelected = new Set(), visibleRows = [];

function fillFolders(id, folders, selected, includeRoot = true) {
  const select = $(id), current = selected ?? select.value;
  select.replaceChildren();
  if (!includeRoot) { const option = make(select, 'option', '', '选择文件夹'); option.value = ''; }
  for (const path of folders) {
    if (!includeRoot && !path) continue;
    const option = make(select, 'option', '', path || '项目根目录'); option.value = path;
  }
  select.value = [...select.options].some((o) => o.value === current) ? current : '';
}
function remoteFiles() {
  const list = $('remoteFiles'), term = fold($('remoteSearch').value.trim());
  list.replaceChildren();
  const files = state.listing.files.filter((f) => !term || fold(f.path).includes(term));
  for (const file of files) {
    const label = make(list, 'label', 'choice');
    const check = make(label, 'input'); check.type = 'checkbox'; check.checked = remoteSelected.has(file.path); check.disabled = state.busy;
    check.addEventListener('change', () => check.checked ? remoteSelected.add(file.path) : remoteSelected.delete(file.path));
    make(label, 'span', '', file.path); make(label, 'small', 'subtle', size(file.size));
  }
  if (!files.length) make(list, 'p', 'empty', '没有找到文件。');
}
const labels = { pending: '待传输', conflict: '目标已存在', protected: '已配对，请通过文本同步处理',
  success: '已完成', skipped: '已跳过', failed: '传输失败', uncertain: '待核验' };
function renderRows() {
  const list = $('planItems'), term = fold($('planSearch').value.trim());
  $('replaceAll').hidden = !term;
  list.replaceChildren();
  if (!state.plan) { visibleRows = []; return; }
  visibleRows = state.plan.items.filter((item) => !term || fold(item.source + ' ' + item.target).includes(term));
  for (const item of visibleRows) {
    const row = make(list, 'div', 'row');
    const checkbox = make(row, 'input'); checkbox.type = 'checkbox'; checkbox.checked = item.selected && (item.action !== 'skip' || item.status === 'conflict');
    checkbox.disabled = state.busy || item.status === 'protected' || item.status === 'success' || item.status === 'uncertain';
    checkbox.setAttribute('aria-label', '选择 ' + item.source);
    checkbox.addEventListener('change', () => send('decide', { id: item.id, action: checkbox.checked ? 'include' : 'skip' }));
    const paths = make(row, 'div', 'paths');
    make(paths, 'strong', '', last(item.source));
    make(paths, 'small', '', '来源 · ' + item.source);
    make(paths, 'small', '', '目标 · ' + item.target);
    const statusLabel = item.action === 'replace' && item.status === 'pending' ? '将覆盖目标' : (labels[item.status] || item.status);
    make(paths, 'small', '', size(item.size) + ' · ' + statusLabel);
    if (item.status === 'conflict') {
      const select = make(row, 'select'); select.setAttribute('aria-label', '冲突处理 ' + item.source); select.disabled = state.busy;
      const wait = make(select, 'option', '', '请选择'); wait.value = '';
      const skip = make(select, 'option', '', '跳过'); skip.value = 'skip';
      if (item.conflict !== 'batch') { const replace = make(select, 'option', '', '覆盖'); replace.value = 'replace'; }
      select.value = '';
      select.addEventListener('change', () => { if (select.value) send('decide', { id: item.id, action: select.value }); });
    }
    if (!['success', 'uncertain'].includes(item.status)) {
      const rename = make(row, 'input'); rename.type = 'text'; rename.value = last(item.target); rename.disabled = state.busy;
      rename.setAttribute('aria-label', '目标文件名 ' + item.source);
      act(row, '修改目标名', () => send('decide', { id: item.id, action: 'rename', name: rename.value })).disabled = state.busy;
    }
    if (item.status === 'protected') act(row, '前往文本同步', () => send('review')).disabled = state.busy;
    if (item.status === 'failed') act(row, '重新检查', () => send('retry', { id: item.id })).disabled = state.busy;
    if (item.message) make(row, 'p', 'message', item.message);
  }
  if (!visibleRows.length) make(list, 'p', 'empty', '没有符合条件的文件。');
}
function renderUncertain() {
  const entries = state.uncertain || [], list = $('uncertainItems');
  $('uncertainSection').hidden = !entries.length;
  list.replaceChildren();
  for (const entry of entries) {
    const row = make(list, 'div', 'row');
    const paths = make(row, 'div', 'paths');
    make(paths, 'strong', '', entry.direction === 'upload' ? '本地 → 网页' : '网页 → 本地');
    if (entry.site && entry.projectId) make(paths, 'small', '', `${entry.connection || ''} · ${siteLabel(entry.site)} · 项目 ${entry.projectId}`);
    make(paths, 'small', '', '本地 · ' + entry.local);
    make(paths, 'small', '', '网页 · ' + entry.remote);
    make(paths, 'small', '', entry.time ? new Date(entry.time).toLocaleString() : '时间未知');
    act(row, '核验结果', () => send('verify', { id: entry.id })).disabled = state.busy;
  }
}
function render() {
  if (!state) return;
  const upload = state.direction === 'upload';
  $('project').textContent = `${state.connection} · ${siteLabel(state.site)} · 项目 ${state.project}`;
  $('limits').hidden = state.connection !== '浏览器';
  $('notice').textContent = state.notice || '';
  renderUncertain();
  $('upload').setAttribute('aria-pressed', String(upload)); $('download').setAttribute('aria-pressed', String(!upload));
  $('sourceHeading').textContent = upload ? '本地来源' : '网页来源';
  $('targetHeading').textContent = upload ? '网页目标' : '本地目标';
  $('sourcePane').classList.toggle('remote', !upload); $('targetPane').classList.toggle('remote', upload);
  $('localSource').hidden = !upload; $('remoteSource').hidden = upload;
  $('remoteDestination').hidden = !upload; $('localDestination').hidden = upload;
  $('sourceLabel').textContent = state.sourceLabel || '尚未选择文件';
  $('chooseFiles').textContent = state.sourceMode === 'files' && state.sourceLabel ? '继续添加文件' : '选择文件';
  $('clearSource').hidden = !state.sourceLabel;
  $('remoteSourceLabel').textContent = state.sourceLabel || '尚未选择网页文件';
  $('localTargetLabel').textContent = state.localTarget || '尚未选择目录';
  $('remoteTargetLabel').textContent = state.remoteTarget || '项目根目录';
  fillFolders('remoteTarget', state.listing.folders, state.remoteTarget);
  fillFolders('remoteSourceFolder', state.listing.folders, undefined, false);
  remoteFiles();
  $('planSection').hidden = !state.plan;
  $('backup').checked = !!state.backup;
  $('warnings').textContent = state.plan?.warnings?.join(' ') || '';
  const items = state.plan?.items || [], selected = items.filter((i) => i.selected && i.status === 'pending' && i.action !== 'skip');
  const conflicts = items.filter((i) => i.selected && i.status === 'conflict');
  const duplicates = conflicts.filter((i) => i.conflict === 'existing');
  $('duplicates').hidden = !duplicates.length;
  $('duplicatesCount').textContent = `目标已有 ${duplicates.length} 个同名文件`;
  const totalSize = selected.reduce((n, i) => n + (i.size || 0), 0);
  $('summary').textContent = `待传输 ${selected.length} 项 · ${size(totalSize)}${selected.some((i) => typeof i.size !== 'number') ? '（部分大小未知）' : ''}${conflicts.length ? ` · 待处理冲突 ${conflicts.length} 项` : ''}`;
  const counts = Object.fromEntries(['success', 'skipped', 'failed', 'uncertain'].map((s) => [s, items.filter((i) => i.status === s || (s === 'skipped' && i.status === 'protected')).length]));
  const completed = counts.success + counts.skipped + counts.failed + counts.uncertain;
  const status = `成功 ${counts.success} · 跳过 ${counts.skipped} · 失败 ${counts.failed} · 待核验 ${counts.uncertain}`;
  $('footerSummary').textContent = !items.length ? '' : state.hasRun || state.transferring ? status : `已选择 ${selected.length + conflicts.length} 项${conflicts.length ? ` · ${conflicts.length} 项待处理` : ''}`;
  $('progressArea').hidden = !state.hasRun && !state.transferring;
  $('progress').value = items.length ? Math.round(completed / items.length * 100) : 0;
  $('progressText').textContent = status;
  $('cancel').hidden = !state.transferring;
  $('retry').hidden = !counts.failed || state.busy;
  $('execute').disabled = state.busy || !selected.length || !!conflicts.length;
  for (const id of ['upload', 'download', 'refresh', 'chooseFiles', 'chooseFolder', 'clearSource', 'chooseTarget', 'newFolder', 'prepare', 'selectRemoteFiles', 'selectRemoteAll', 'selectRemoteFolder', 'remoteTarget', 'remoteSourceFolder', 'backup', 'includeAll', 'skipAll', 'replaceAll', 'skipDuplicates', 'replaceDuplicates']) $(id).disabled = state.busy;
  renderRows();
}
$('upload').onclick = () => { remoteSelected.clear(); send('direction', { value: 'upload' }); };
$('download').onclick = () => { remoteSelected.clear(); send('direction', { value: 'download' }); };
for (const id of ['chooseFiles', 'chooseFolder', 'clearSource', 'chooseTarget', 'refresh', 'prepare', 'execute', 'cancel']) $(id).onclick = () => send(id);
$('retry').onclick = () => send('retry');
$('remoteSearch').addEventListener('input', () => state && remoteFiles());
$('planSearch').addEventListener('input', () => state && renderRows());
$('remoteTarget').onchange = (e) => send('remoteTarget', { path: e.target.value });
$('newFolder').onclick = () => send('newFolder', { parent: $('remoteTarget').value });
$('selectRemoteFiles').onclick = () => send('remoteFiles', { paths: [...remoteSelected] });
$('selectRemoteAll').onclick = () => {
  const term = fold($('remoteSearch').value.trim());
  state.listing.files.filter((f) => !term || fold(f.path).includes(term)).forEach((f) => remoteSelected.add(f.path));
  remoteFiles();
};
$('selectRemoteFolder').onclick = () => send('remoteFolder', { path: $('remoteSourceFolder').value });
$('backup').onchange = (e) => send('backup', { value: e.target.checked });
$('includeAll').onclick = () => send('batch', { action: 'include', ids: visibleRows.filter((x) => !['protected', 'success', 'uncertain'].includes(x.status)).map((x) => x.id) });
$('skipAll').onclick = () => send('batch', { action: 'skip', ids: visibleRows.filter((x) => !['protected', 'success', 'uncertain'].includes(x.status)).map((x) => x.id) });
$('replaceAll').onclick = () => send('batch', { action: 'replace', ids: visibleRows.filter((x) => x.status === 'conflict' && x.conflict !== 'batch').map((x) => x.id) });
$('skipDuplicates').onclick = () => send('batchDuplicates', { action: 'skip' });
$('replaceDuplicates').onclick = () => send('batchDuplicates', { action: 'replace' });
window.addEventListener('message', ({ data }) => { if (data?.kind === 'state' && data.state) { state = data.state; render(); } });
send('ready');

import { node, button } from './ui.js';
const api = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const send = (kind, fields = {}) => api.postMessage({ kind, ...fields });
let entries = [], assetEntries = [], assetSelected = new Set(), selected = new Set(), details = new Map(), defaultRoot = '', currentProject = '', autoSettings, limit = 50, assetLimit = 50;
let cleanupItems = [], cleanupLimit = 50, cleanupGeneration = 0;
const size = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const date = (n) => n ? new Date(n).toLocaleString() : '时间未知';
const filtered = () => {
  const text = $('search').value.trim().toLocaleLowerCase(), kind = $('kind').value, root = $('scope').value,
    site = $('site').value, operation = $('operation').value;
  const from = $('fromDate').value ? new Date($('fromDate').value + 'T00:00:00').getTime() : 0;
  const to = $('toDate').value ? new Date($('toDate').value + 'T23:59:59.999').getTime() : Infinity;
  return entries.filter((e) => (!text || [e.project, e.root, e.site, e.operation, ...e.files.flatMap(f => [f.local, f.remote])].join(' ').toLocaleLowerCase().includes(text)) &&
    (!kind || e.kind === kind) && (!site || e.site === site) && (!operation || e.operation === operation) &&
    (root !== 'current' || !!defaultRoot && e.root === defaultRoot && (!currentProject || e.project === currentProject)) &&
    ((!from && to === Infinity) || e.time >= from && e.time <= to));
};
function option(parent, value, label) { const o = node(parent, 'option', '', label); o.value = value; return o; }
const visible = () => filtered().slice(0, limit);
const filteredAssets = () => {
  const text = $('search').value.trim().toLocaleLowerCase(), kind = $('kind').value, root = $('scope').value,
    site = $('site').value, operation = $('operation').value;
  const from = $('fromDate').value ? new Date($('fromDate').value + 'T00:00:00').getTime() : 0;
  const to = $('toDate').value ? new Date($('toDate').value + 'T23:59:59.999').getTime() : Infinity;
  return assetEntries.filter((e) => (!text || [e.projectId, e.root, e.site, e.local, e.remote, '文件传输备份'].join(' ').toLocaleLowerCase().includes(text)) &&
    (!kind || e.kind === kind) && (!site || e.site === site) && (!operation || operation === '文件传输备份') &&
    (root !== 'current' || !!defaultRoot && e.root === defaultRoot && (!currentProject || e.projectId === currentProject)) &&
    ((!from && to === Infinity) || e.time >= from && e.time <= to));
};
const visibleAssets = () => filteredAssets().slice(0, assetLimit);
function dismissPreview() { cleanupGeneration++; cleanupItems = []; $('cleanupPreview').hidden = true; $('cleanupList').replaceChildren(); send('discardPlan'); }
function requestPlan(kind, fields) {
  cleanupGeneration++; cleanupItems = []; $('cleanupPreview').hidden = true; $('cleanupList').replaceChildren();
  send(kind, { ...fields, request: cleanupGeneration });
}
function renderCleanup() {
  const list = $('cleanupList'); list.replaceChildren();
  for (const item of cleanupItems.slice(0, cleanupLimit)) node(list, 'li', '', item);
  $('cleanupMore').hidden = cleanupLimit >= cleanupItems.length;
  $('cleanupShown').textContent = '已显示 ' + Math.min(cleanupLimit, cleanupItems.length) + ' / ' + cleanupItems.length + ' 份';
}
function filterChanged() {
  limit = 50;
  assetLimit = 50;
  const keys = new Set(visible().map(e => e.key));
  selected = new Set([...selected].filter(key => keys.has(key)));
  const assets = new Set(visibleAssets().map(e => e.id));
  assetSelected = new Set([...assetSelected].filter(id => assets.has(id)));
  dismissPreview();
  render(); renderAssets();
}
function fillOptions(id, values, all) {
  const select = $(id), current = select.value;
  select.replaceChildren(); option(select, '', all);
  for (const value of [...new Set(values.filter(Boolean))].sort()) option(select, value, value);
  select.value = [...select.options].some(o => o.value === current) ? current : '';
}
function render() {
  const matches = filtered(), items = matches.slice(0, limit);
  $('statsCount').textContent = String(entries.length + assetEntries.length);
  $('statsSize').textContent = size([...entries, ...assetEntries].reduce((n, e) => n + e.size, 0));
  $('statsProjects').textContent = String(new Set([...entries.map(e => [e.kind, e.site, e.project, e.root].join('|')), ...assetEntries.map(e => [e.kind, e.site, e.projectId, e.root].join('|'))]).size);
  $('statsPinned').textContent = String(entries.filter(e => e.pinned).length);
  $('shown').textContent = '已显示 ' + items.length + ' / ' + matches.length + ' 份 · 已选 ' + selected.size + ' 份';
  $('showMore').hidden = items.length >= matches.length;
  $('entries').replaceChildren();
  if (!items.length) node($('entries'), 'p', 'empty', '没有符合条件的备份。');
  for (const e of items) {
    const card = node($('entries'), 'article', 'backup');
    const top = node(card, 'div', 'backup-top');
    const check = node(top, 'input'); check.type = 'checkbox'; check.checked = selected.has(e.key); check.disabled = !!e.protectedReason || e.pinned;
    check.setAttribute('aria-label', '选择 ' + (e.project || '未知项目') + ' ' + date(e.time));
    check.onchange = () => { check.checked ? selected.add(e.key) : selected.delete(e.key); dismissPreview(); render(); };
    node(top, 'strong', '', (e.project || '未知项目') + ' · ' + date(e.time));
    if (e.pinned) node(top, 'span', 'flag', '已标记保留');
    button(top, e.pinned ? '取消保留' : '标记保留', () => { dismissPreview(); send('pin', { key: e.key, pinned: !e.pinned }); }, 'outline');
    button(top, details.has(e.key) ? '收起' : '查看原文', () => {
      if (details.has(e.key)) { details.delete(e.key); render(); } else send('detail', { key: e.key });
    }, 'outline');
    button(top, '删除', () => requestPlan('plan', { keys: [e.key] }), 'outline').disabled = !!e.protectedReason || e.pinned;
    const meta = node(card, 'div', 'backup-meta');
    for (const value of [e.kind === 'git' ? 'Overleaf Git' : '浏览器', e.site || '站点未知', e.operation || '写前备份', size(e.size)]) node(meta, 'span', '', value);
    node(card, 'p', 'paths', e.root ? '目录 ' + e.root : '目录未知');
    if (e.files.length) node(card, 'p', 'paths subtle', e.files.map(f => f.local + ' ↔ ' + f.remote).join('　｜　'));
    if (e.protectedReason) node(card, 'p', 'flag', '受保护 · ' + e.protectedReason);
    if (details.has(e.key)) renderDetails(card, e, details.get(e.key));
  }
}
function renderAssets() {
  const area = $('assetEntries'); area.replaceChildren();
  const matches = filteredAssets(), visible = visibleAssets();
  $('assetShown').textContent = '已显示 ' + visible.length + ' / ' + matches.length + ' 份 · 已选 ' + assetSelected.size + ' 份';
  $('assetMore').hidden = visible.length >= matches.length;
  if (!visible.length) node(area, 'p', 'empty', '没有符合条件的文件传输备份。');
  for (const e of visible) {
    const card = node(area, 'article', 'backup');
    const top = node(card, 'div', 'backup-top');
    const check = node(top, 'input'); check.type = 'checkbox'; check.checked = assetSelected.has(e.id); check.disabled = !!e.protectedReason;
    check.setAttribute('aria-label', '选择文件备份 ' + (e.direction === 'upload' ? e.remote : e.local));
    check.onchange = () => { check.checked ? assetSelected.add(e.id) : assetSelected.delete(e.id); renderAssets(); };
    node(top, 'strong', '', (e.direction === 'upload' ? e.remote : e.local) + ' · ' + date(e.time));
    button(top, '另存为…', () => send('assetExport', { id: e.id }), 'outline');
    button(top, '恢复原位置', () => send('assetRestore', { id: e.id }), 'outline').disabled = !!e.protectedReason;
    button(top, '删除', () => send('assetDelete', { entries: [{ id: e.id, revision: e.revision }] }), 'outline').disabled = !!e.protectedReason;
    const meta = node(card, 'div', 'backup-meta');
    for (const value of [e.kind === 'git' ? 'Overleaf Git' : '浏览器', e.site, e.projectId, e.direction === 'upload' ? '网页写前备份' : '本地写前备份', size(e.size)]) node(meta, 'span', '', value);
    node(card, 'p', 'paths subtle', e.local + ' ↔ ' + e.remote);
    if (e.protectedReason) node(card, 'p', 'flag', '受保护 · ' + e.protectedReason);
  }
}
function renderDetails(card, entry, info) {
  const area = node(card, 'div', 'contents');
  if (!info.files.length) { node(area, 'p', 'flag', '备份内容无法读取。'); return; }
  info.files.forEach((f, index) => {
    const row = node(area, 'section', 'content-row');
    node(row, 'strong', '', f.local + ' ↔ ' + f.remote);
    const tools = node(row, 'div', 'contents-actions');
    const source = node(tools, 'select'); source.setAttribute('aria-label', '选择备份内容');
    option(source, 'local', '写前本地版本'); option(source, 'remote', '写前网页版本'); option(source, 'target', '当时准备应用的版本');
    const pre = node(row, 'pre');
    const show = () => { pre.textContent = source.value === 'local' ? f.beforeLocal : source.value === 'remote' ? f.beforeRemote : f.target; };
    source.onchange = show; show();
    button(tools, '复制', () => send('copy', { key: entry.key, index, source: source.value }), 'outline');
    button(tools, '另存为…', () => send('export', { key: entry.key, index, source: source.value }), 'outline');
    button(tools, '与当前本地比较', () => send('compare', { key: entry.key, index, source: source.value }), 'outline');
    button(tools, '审阅并恢复', () => send('restore', { key: entry.key, index, source: source.value }), 'outline');
  });
}
for (const id of ['search', 'kind', 'scope', 'site', 'operation', 'fromDate', 'toDate']) $(id).addEventListener(id === 'search' ? 'input' : 'change', filterChanged);
$('showMore').onclick = () => { limit += 50; render(); };
$('selectVisible').onclick = () => { for (const e of visible()) if (!e.protectedReason && !e.pinned) selected.add(e.key); dismissPreview(); render(); };
$('clear').onclick = () => { selected.clear(); assetSelected.clear(); dismissPreview(); render(); renderAssets(); };
$('deleteSelected').onclick = () => { const keys = new Set(visible().map(e => e.key)); requestPlan('plan', { keys: [...selected].filter(key => keys.has(key)) }); };
$('cleanOlder').onclick = () => { const days = Number($('olderDays').value); if (Number.isInteger(days) && days >= 1) requestPlan('plan', { keys: visible().filter(e => e.time && e.time < Date.now() - days * 86400000).map(e => e.key) }); else $('notice').textContent = '请输入至少 1 天。'; };
$('cleanKeep').onclick = () => { const keep = Number($('keepCount').value); if (Number.isInteger(keep) && keep >= 1) requestPlan('planKeep', { keys: visible().map(e => e.key), keep }); else $('notice').textContent = '请输入至少保留 1 份。'; };
$('confirmCleanup').onclick = () => send('confirmPlan');
$('cancelCleanup').onclick = dismissPreview;
$('cleanupMore').onclick = () => { cleanupLimit += 50; renderCleanup(); };
$('saveSettings').onclick = () => send('settings', { enabled: $('auto').checked, days: Number($('days').value), keep: Number($('keep').value) });
$('assetSelect').onclick = () => { for (const e of visibleAssets()) if (!e.protectedReason) assetSelected.add(e.id); renderAssets(); };
$('assetMore').onclick = () => { assetLimit += 50; renderAssets(); };
$('assetDelete').onclick = () => send('assetDelete', { entries: visibleAssets().filter(e => assetSelected.has(e.id) && !e.protectedReason).map(e => ({ id: e.id, revision: e.revision })) });
window.addEventListener('message', ({data}) => {
  if (data.kind === 'model') {
    entries = data.entries; defaultRoot = data.root || ''; currentProject = data.project || ''; autoSettings = data.settings;
    assetEntries = data.assetEntries || [];
    const removableAssets = new Set(assetEntries.filter(e => !e.protectedReason).map(e => e.id));
    assetSelected = new Set([...assetSelected].filter(id => removableAssets.has(id)));
    const live = new Map(entries.map(e => [e.key, e]));
    for (const [key, detail] of details) if (!live.has(key) || live.get(key).revision !== detail.revision) details.delete(key);
    fillOptions('site', [...entries.map(e => e.site), ...assetEntries.map(e => e.site)], '全部站点');
    fillOptions('operation', [...entries.map(e => e.operation), ...(assetEntries.length ? ['文件传输备份'] : [])], '全部操作');
    $('scopeCurrent').disabled = !defaultRoot;
    if (!defaultRoot && $('scope').value === 'current') $('scope').value = 'all';
    const visibleKeys = new Set(visible().filter(e => !e.protectedReason && !e.pinned).map(e => e.key));
    selected = new Set([...selected].filter(key => visibleKeys.has(key)));
    $('auto').checked = autoSettings.enabled; $('days').value = autoSettings.days; $('keep').value = autoSettings.keep;
    render(); renderAssets();
  } else if (data.kind === 'detail') { if (entries.some(e => e.key === data.entry.key && e.revision === data.entry.revision)) details.set(data.entry.key, data.entry); render(); }
  else if (data.kind === 'cleanupPreview' && data.request === cleanupGeneration) {
    $('cleanupPreview').hidden = false;
    $('cleanupSummary').textContent = '准备删除 ' + data.items.length + ' 份，预计释放 ' + size(data.bytes) + (data.blocked ? '。另有 ' + data.blocked + ' 份受保护并保留。' : '。');
    cleanupItems = data.items; cleanupLimit = 50; renderCleanup();
    $('cleanupPreview').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  } else if (data.kind === 'cleanupDone') { cleanupItems = []; $('cleanupPreview').hidden = true; $('cleanupList').replaceChildren(); for (const key of data.keys) { details.delete(key); selected.delete(key); } render(); }
  else if (data.kind === 'notice') $('notice').textContent = data.message;
});
send('ready');

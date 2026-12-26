const api = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const make = (parent, tag, cls, text) => {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (text !== undefined) element.textContent = text;
  parent.append(element);
  return element;
};
const button = (parent, text, action, cls = '') => {
  const result = make(parent, 'button', cls, text);
  result.type = 'button';
  result.addEventListener('click', action);
  return result;
};
const fold = (value) => value.normalize('NFC').toLowerCase();
const base = (value) => value.split('/').pop();
let data, pairs = [], excluded = [], localChoice, remoteChoice, types = [];
const allowed = (path) => types.includes(path.split('.').pop().toLowerCase());
const same = (a, b) => a.path === b.path && a.documentId === b.documentId;
const freeLocal = () => {
  const used = new Set([...pairs.map((p) => p.local), ...excluded].map(fold));
  return data.locals.filter((local) => allowed(local) && !used.has(fold(local)));
};
const freeRemote = () => {
  const paths = new Set(pairs.map((p) => fold(p.path)));
  const ids = new Set(pairs.map((p) => fold(p.documentId)));
  return data.files.filter((f) => allowed(f.path) && !paths.has(fold(f.path)) && !ids.has(fold(f.documentId)));
};
const notice = (message) => { $('notice').textContent = message; };
function recommend(byName) {
  const locals = freeLocal(), files = freeRemote();
  const paths = new Map(files.map((f) => [f.path, f]));
  const usedPaths = new Set(pairs.map((p) => fold(p.path)));
  const usedIds = new Set(pairs.map((p) => fold(p.documentId)));
  const usedLocals = new Set(pairs.map((p) => fold(p.local)));
  const localNames = new Map(), remoteNames = new Map(), uniqueRemote = new Map();
  for (const local of data.locals) localNames.set(base(local), (localNames.get(base(local)) || 0) + 1);
  for (const file of data.files) {
    const name = base(file.path);
    remoteNames.set(name, (remoteNames.get(name) || 0) + 1);
    uniqueRemote.set(name, file);
  }
  let count = 0;
  const add = (local, file) => {
    if (!file || !allowed(local) || !allowed(file.path) || usedLocals.has(fold(local)) || usedPaths.has(fold(file.path)) || usedIds.has(fold(file.documentId))) return;
    pairs.push({ local, path: file.path, documentId: file.documentId });
    usedLocals.add(fold(local));
    usedPaths.add(fold(file.path));
    usedIds.add(fold(file.documentId));
    count++;
  };
  for (const local of locals) add(local, paths.get(local));
  if (byName) {
    for (const local of locals) {
      const name = base(local);
      if (localNames.get(name) !== 1 || remoteNames.get(name) !== 1) continue;
      const file = uniqueRemote.get(name);
      if (file && paths.has(file.path)) add(local, file);
    }
  }
  localChoice = remoteChoice = undefined;
  notice(count ? '已补充 ' + count + ' 对，请核对后保存。' : '没有新的无歧义推荐。');
  render();
}
function showFile(parent, path, tone, id, missing = false) {
  const file = make(parent, 'div', 'file ' + tone);
  const extension = path.split('.').pop().toLowerCase();
  const icon = make(file, 'span', 'file-icon', ({ bib: '📚', md: '📝', txt: '📝', cls: '⚙' })[extension] || '▤');
  icon.setAttribute('aria-hidden', 'true');
  const info = make(file, 'span', 'file-info');
  const name = make(info, 'strong', '', base(path) || path);
  name.title = path;
  const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) + '/' : '';
  if (directory) make(info, 'small', 'directory', directory).title = path;
  if (missing) make(info, 'small', 'warning', '文件缺失或身份已变化');
  if (id && id !== path) {
    const short = id.length > 13 ? id.slice(0, 6) + '…' + id.slice(-4) : id;
    const detail = make(info, 'small', 'file-id', 'ID · ' + short);
    detail.title = id;
    detail.tabIndex = 0;
    detail.setAttribute('aria-label', '文档 ID ' + id);
  }
  return file;
}
function matches(...values) {
  const term = $('search').value.trim().toLocaleLowerCase();
  return !term || values.some((value) => value.toLocaleLowerCase().includes(term));
}
function render() {
  if (!data) return;
  const filter = $('filter').value;
  $('project').textContent = data.source + ' · ' + data.project;
  $('empty-hint').hidden = !data.allowEmpty;
  $('summary').textContent = pairs.length + ' 对文件';
  $('filtered').textContent = data.filtered ? '已过滤 ' + data.filtered + ' 个不安全或有歧义的文件。' : '';
  $('pair-count').textContent = String(pairs.length);
  $('local-count').textContent = freeLocal().length + ' 个未配对';
  $('remote-count').textContent = freeRemote().length + ' 个未配对';
  $('excluded-count').textContent = String(excluded.length);
  $('clear').disabled = !pairs.length;
  $('save').disabled = (!data.allowEmpty && !pairs.length) || !!localChoice || !!remoteChoice;
  $('save').title = localChoice || remoteChoice ? '请先配对所选文件或清除选择。' : '';
  const list = $('pairs'); list.replaceChildren();
  const localSet = new Set(data.locals);
  const remoteSet = new Set(data.files.map((f) => JSON.stringify([f.path, f.documentId])));
  const available = (pair) => localSet.has(pair.local) && remoteSet.has(JSON.stringify([pair.path, pair.documentId]));
  const visiblePairs = pairs.filter((p) =>
    ['all', 'paired', ...(available(p) ? [] : ['issue'])].includes(filter) &&
    matches(p.local, p.path, p.documentId),
  );
  for (const p of visiblePairs) {
    const row = make(list, 'div', 'pair-row' + (available(p) ? '' : ' invalid'));
    showFile(row, p.local, 'local', '', !localSet.has(p.local));
    const connector = make(row, 'span', 'connector', '↔');
    connector.setAttribute('aria-label', '已配对');
    showFile(row, p.path, 'remote', p.documentId,
      !remoteSet.has(JSON.stringify([p.path, p.documentId])));
    const actions = make(row, 'div', 'row-actions');
    if (!allowed(p.local) || !allowed(p.path)) make(actions, 'span', 'warning', '已暂停 · 文件类型未启用');
    button(actions, '解除', () => {
      pairs = pairs.filter((x) => x !== p);
      localChoice = remoteChoice = undefined;
      notice('已解除配对，可重新选择两侧文件。');
      render();
    }, 'quiet');
    if (data.canExclude) button(actions, '排除', () => {
      pairs = pairs.filter((x) => x !== p);
      excluded.push(p.local);
      localChoice = remoteChoice = undefined;
      notice('已排除本地文件。');
      render();
    }, 'quiet');
  }
  if (!visiblePairs.length) make(list, 'p', 'empty', pairs.length ? '当前筛选没有配对。' : '尚无配对。');
  $('pairs-section').hidden = filter === 'free' || filter === 'excluded';

  const localList = $('locals'), remoteList = $('remotes');
  localList.replaceChildren(); remoteList.replaceChildren();
  if (filter === 'all' || filter === 'free') {
    for (const local of freeLocal().filter((s) => matches(s))) {
      const row = make(localList, 'div', 'candidate');
      const pick = button(row, '', () => { localChoice = local; render(); }, 'candidate-button');
      pick.setAttribute('aria-pressed', String(localChoice === local));
      showFile(pick, local, 'local');
      if (data.canExclude) button(row, '排除', () => {
        excluded.push(local);
        if (localChoice === local) localChoice = undefined;
        render();
      }, 'quiet');
    }
    for (const file of freeRemote().filter((f) => matches(f.path, f.documentId))) {
      const row = make(remoteList, 'div', 'candidate');
      const pick = button(row, '', () => { remoteChoice = file; render(); }, 'candidate-button');
      pick.setAttribute('aria-pressed', String(!!remoteChoice && same(remoteChoice, file)));
      showFile(pick, file.path, 'remote', file.documentId);
    }
  }
  if (!localList.childElementCount) make(localList, 'p', 'empty', '没有符合条件的本地文件。');
  if (!remoteList.childElementCount) make(remoteList, 'p', 'empty', '没有符合条件的网页文件。');
  $('available-section').hidden = filter !== 'all' && filter !== 'free';
  const ex = $('excluded'); ex.replaceChildren();
  for (const local of excluded.filter((s) => matches(s))) {
    const row = make(ex, 'div', 'excluded-row');
    showFile(row, local, 'local', '', !localSet.has(local));
    button(row, '恢复', () => {
      excluded = excluded.filter((x) => x !== local);
      notice('已恢复本地文件。');
      render();
    }, 'quiet');
  }
  $('excluded-section').hidden = !data.canExclude || !excluded.length || !['all', 'excluded'].includes(filter);
  $('selected').textContent = localChoice || remoteChoice
    ? '已选 ' + (localChoice || '本地待选') + ' ↔ ' + (remoteChoice?.path || '网页待选')
    : '尚未选择文件';
  $('link').disabled = !localChoice || !remoteChoice;
}
window.addEventListener('message', (event) => {
  const message = event.data;
  if (message?.kind === 'init') {
    data = message.data;
    pairs = data.pairs.map((p) => ({ ...p }));
    excluded = [...data.excluded];
    types = [...(data.types ?? ['tex', 'bib', 'md', 'txt', 'cls'])];
    document.querySelectorAll('#types input').forEach((input) => { input.checked = types.includes(input.value); });
    localChoice = remoteChoice = undefined;
    render();
  } else if (message?.kind === 'notice') notice(message.message);
});
$('search').addEventListener('input', render);
$('filter').addEventListener('change', render);
document.querySelectorAll('#types input').forEach((input) => input.addEventListener('change', () => {
  types = [...document.querySelectorAll('#types input:checked')].map((item) => item.value);
  localChoice = remoteChoice = undefined;
  render();
}));
function setTypes(values) {
  types = values;
  document.querySelectorAll('#types input').forEach((input) => { input.checked = types.includes(input.value); });
  localChoice = remoteChoice = undefined;
  render();
}
$('typesAll').addEventListener('click', () => setTypes(['tex', 'bib', 'md', 'txt', 'cls']));
$('typesTex').addEventListener('click', () => setTypes(['tex']));
$('path').addEventListener('click', () => recommend(false));
$('name').addEventListener('click', () => recommend(true));
$('clear').addEventListener('click', () => {
  pairs = [];
  localChoice = remoteChoice = undefined;
  notice('已清空配对，保存前可以重新选择。');
  render();
});
$('link').addEventListener('click', () => {
  if (!localChoice || !remoteChoice) return;
  pairs.push({ local: localChoice, path: remoteChoice.path, documentId: remoteChoice.documentId });
  localChoice = remoteChoice = undefined;
  notice('已添加配对，请核对后保存。');
  render();
});
$('unselect').addEventListener('click', () => { localChoice = remoteChoice = undefined; render(); });
$('cancel').addEventListener('click', () => api.postMessage({ kind: 'cancel' }));
$('save').addEventListener('click', () => api.postMessage({ kind: 'save', pairs, excluded, types }));
api.postMessage({ kind: 'ready' });

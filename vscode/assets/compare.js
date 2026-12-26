import { diffArrays } from 'diff';
import { matches } from '../src/locations';

const api = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const lines = (s) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const pieces = (s) => Array.from(s);
const changes = [];
let current = -1;
let selected = false;
let started = false;
let direct = false;

function setBusy(busy) {
  selected = busy;
  for (const id of ['push', 'pull', 'merge', 'skip', 'cancel']) $(id).disabled = busy;
}

function label(element, value) {
  element.textContent = value;
  element.title = value;
}
function choose(decision) {
  if (selected) return;
  setBusy(true);
  $('selected').textContent = direct ? '正在准备确认…' : {
    push: '已选择本地版本，请继续确认同步。',
    pull: '已选择网页版本，请继续确认同步。',
    merge: '已选择逐行合并。',
    skip: $('cancel').hidden ? '已跳过本次处理。' : '已核对，请继续确认。',
    cancel: '已取消核对。',
  }[decision];
  api.postMessage({ kind: 'decide', decision });
}
for (const id of ['push', 'pull', 'merge', 'skip', 'cancel']) $(id).addEventListener('click', () => choose(id));
function showChange() {
  $('count').textContent = `${changes.length} 处差异 · ${current + 1} / ${changes.length}`;
  changes[current].node.style.scrollMarginTop = Math.ceil(document.querySelector('.mast').getBoundingClientRect().height + 12) + 'px';
  changes[current].node.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function go(step) {
  if (!changes.length) return;
  current = current < 0 ? (step < 0 ? changes.length - 1 : 0) : (current + step + changes.length) % changes.length;
  showChange();
}
$('previous').addEventListener('click', () => go(-1));
$('next').addEventListener('click', () => go(1));

function setNavigation(count) {
  $('count').textContent = count === null ? '差异过多，已显示全文' : count ? `${count} 处差异` : '内容一致';
  $('previous').disabled = $('next').disabled = !count;
}
function element(tag, className, value) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (value !== undefined) item.textContent = value;
  return item;
}
function highlight(a, b, deadline) {
  if (a === b || a.length + b.length > 2400 || performance.now() > deadline) return;
  const result = diffArrays(pieces(a), pieces(b), { maxEditLength: 200, timeout: 12 });
  if (result && result.length < 200) return result;
}
function cell(parent, side, value, number, other, deadline) {
  const cell = element('div', 'cell ' + side + (value === undefined ? ' blank' : ''));
  const gutter = element('span', 'line-number', number === undefined ? '' : String(number));
  gutter.setAttribute('aria-hidden', 'true');
  const code = element('code', 'line-text');
  if (value !== undefined) {
    const content = value.endsWith('\n') ? value.slice(0, -1) : value;
    const counterpart = other?.endsWith('\n') ? other.slice(0, -1) : other;
    const diffs = counterpart !== undefined ? highlight(side === 'local' ? content : counterpart, side === 'local' ? counterpart : content, deadline) : undefined;
    if (diffs) {
      for (const part of diffs) {
        if ((side === 'local' && part.added) || (side === 'remote' && part.removed)) continue;
        const changed = side === 'local' ? part.removed : part.added;
        code.append(element(changed ? 'mark' : 'span', changed ? 'inline-change' : '', part.value.join('')));
      }
    } else code.textContent = content;
    if (other !== undefined && value.endsWith('\n') !== other.endsWith('\n')) {
      const end = element('span', 'ending', value.endsWith('\n') ? '↵' : '无换行');
      end.title = value.endsWith('\n') ? '此行以换行符结尾' : '文件末尾没有换行符';
      code.append(end);
    }
  }
  cell.append(gutter, code);
  parent.append(cell);
}
function fallback(a, b) {
  const grid = element('div', 'fallback');
  for (const [side, text] of [['local', a], ['remote', b]]) {
    const pre = element('pre', 'fallback-file ' + side, text);
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', side === 'local' ? '本地文件全文' : '网页文件全文');
    grid.append(pre);
  }
  $('content').replaceChildren(grid);
  setNavigation(null);
}
function render(data) {
  label($('localPath'), data.localPath);
  label($('remotePath'), data.remotePath);
  label($('source'), data.source);
  const detailed = data.acknowledge || data.status.length > 10;
  label($('status'), detailed ? '' : data.status);
  label($('statusDetail'), detailed ? data.status : '');
  $('statusDetail').hidden = !detailed || !data.status;
  $('directions').hidden = !data.decide && !data.acknowledge;
  $('choiceGrid').hidden = !data.decide || !!data.acknowledge;
  $('merge').hidden = !(direct || (data.decide && data.merge && !data.acknowledge));
  if (direct || !($('merge').hidden)) $('prompt').textContent = '选择整份文件的版本，或逐行合并';
  if (data.acknowledge) {
    $('prompt').textContent = '核对本地与网页版本';
    $('push').hidden = $('pull').hidden = true;
    $('skip').textContent = '已核对';
    $('skip').classList.add('primary');
    $('cancel').hidden = false;
  }
  const a = lines(data.local), b = lines(data.remote);
  if (a.length + b.length > 24000 || data.local.length + data.remote.length > 1200000) {
    fallback(data.local, data.remote);
    return;
  }
  const chunks = diffArrays(a, b, { maxEditLength: 1600, timeout: 220 });
  if (!chunks) {
    fallback(data.local, data.remote);
    return;
  }
  const fragment = document.createDocumentFragment();
  const deadline = performance.now() + 180;
  let localNumber = 1, remoteNumber = 1;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!chunk.added && !chunk.removed) {
      for (const line of chunk.value) {
        const row = element('div', 'text-row');
        cell(row, 'local', line, localNumber++, line, deadline);
        cell(row, 'remote', line, remoteNumber++, line, deadline);
        fragment.append(row);
      }
      continue;
    }
    let removed = [], added = [];
    while (i < chunks.length && (chunks[i].removed || chunks[i].added)) {
      if (chunks[i].removed) removed = removed.concat(chunks[i].value);
      else added = added.concat(chunks[i].value);
      i++;
    }
    i--;
    let first;
    const location = {
      local: { start: localNumber, count: removed.length },
      remote: { start: remoteNumber, count: added.length },
    };
    for (let n = 0; n < Math.max(removed.length, added.length); n++) {
      const row = element('div', 'text-row changed');
      if (!first) first = row;
      const left = removed[n], right = added[n];
      cell(row, 'local', left, left === undefined ? undefined : localNumber++, right, deadline);
      cell(row, 'remote', right, right === undefined ? undefined : remoteNumber++, left, deadline);
      fragment.append(row);
    }
    if (first) changes.push({ node: first, location });
  }
  $('content').replaceChildren(fragment);
  setNavigation(changes.length);
  if (data.at && changes.length) {
    const found = changes.findIndex((change) => matches(data.at, change.location));
    if (found >= 0) {
      current = found;
      showChange();
    }
  }
}
window.addEventListener('message', ({ data }) => {
  if (data?.kind === 'init' && !started) {
    started = true;
    direct = data.direct === true;
    render(data.data);
  } else if (direct && data?.kind === 'retry') {
    setBusy(false);
    $('selected').textContent = typeof data.message === 'string' ? data.message : '请重新选择。';
  }
});
api.postMessage({ kind: 'ready' });

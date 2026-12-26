import { diffArrays } from 'diff';
import { node, button, icon, hint } from './ui.js';
import { lines, locations, rangeLabel, locationLabel, matches } from '../src/locations';
import { assemble } from '../src/assemble';

const api = acquireVsCodeApi(),
  $ = (id) => document.getElementById(id);
const fields = ['local', 'remote', 'base', 'value', 'backup'];
const undo = [], redo = [];
let blocks = [],
  ranges = [],
  current = -1,
  conflict = false,
  busy = false,
  compactView = true,
  timer;
const both = (a, b) => a && b && !a.endsWith('\n') ? a + '\n' + b : a + b;
const equal = (b) => !b.open && b.local === b.remote && b.local === b.value && (b.backup === undefined || b.backup === b.local);
// A diff3 stable block may contain independent edits, even if the two sides
// differ. Keep it out of the conflict index, including after a draft reload.
const listed = (b) => b.open || b.reviewed || (b.backup !== undefined && !equal(b)) || (!conflict && !equal(b));
const targets = () => blocks.flatMap((b, i) => (listed(b) ? [i] : []));
function save() {
  clearTimeout(timer);
  api.setState({ blocks });
  api.postMessage({ kind: 'draft', blocks });
}
function remember() {
  redo.length = 0;
  undo.push({ blocks: structuredClone(blocks), current });
  if (undo.length > 20) undo.shift();
}
function change(i, fn) {
  if (busy) return;
  remember();
  current = fn() ?? i;
  render();
  save();
  go(current);
}
function split(b, n) {
  const first = { open: true, origin: b.origin },
    second = { open: true, origin: b.origin };
  for (const field of fields) {
    if (field === 'backup' && b.backup === undefined) continue;
    const rows = lines(b[field] ?? '');
    first[field] = rows.slice(0, n).join('');
    second[field] = rows.slice(n).join('');
  }
  return [first, second];
}
function combine(i, offset) {
  const start = offset < 0 ? i - 1 : i;
  const [a, b] = blocks.slice(start, start + 2);
  const neighbor = offset < 0 ? a : b;
  const join = (x, y) => Object.fromEntries([...fields.filter((k) => k !== 'backup' || x.backup !== undefined || y.backup !== undefined).map((k) => [k, (x[k] ?? '') + (y[k] ?? '')]), ['open', true], ['origin', x.origin && x.origin === y.origin ? x.origin : undefined]]);
  if (equal(neighbor) && lines(neighbor.local).length > 1) {
    if (offset < 0) {
      const [left, right] = split(a, lines(a.local).length - 1);
      left.open = false;
      blocks.splice(start, 2, left, join(right, b));
    } else {
      const [left, right] = split(b, 1);
      right.open = false;
      blocks.splice(start, 2, join(a, left), right);
    }
    return i;
  }
  blocks.splice(start, 2, join(a, b));
  return start;
}

// Keep punctuation, spaces, CJK characters and line endings as literal tokens.
// Bound fine-grained work; a very large rewrite still gets line highlighting.
const tokenize = (s) => s.match(/\p{Script=Han}|[\p{Script=Latin}\p{N}_]+|[ \t]+|./gsu) || [];
function differences(b) {
  if (b.local === b.remote) return undefined;
  if (b.local.length + b.remote.length > 32000) return null;
  return diffArrays(tokenize(b.local), tokenize(b.remote), { maxEditLength: 350 }) ?? null;
}
function source(parent, text, start, key, changes) {
  if (!text) {
    node(parent, 'p', 'empty', '此处没有内容');
    return;
  }
  const rows = lines(text);
  let pos = 0,
    body;
  function append(s, emphasize) {
    for (const piece of lines(s)) {
      if (!body) {
        const row = node(parent, 'div', 'line');
        node(row, 'span', 'number', String(start + pos)).setAttribute('aria-hidden', 'true');
        body = node(row, 'code');
      }
      const newline = piece.endsWith('\n');
      if (piece !== '\n') node(body, emphasize ? 'mark' : 'span', '', newline ? piece.slice(0, -1) : piece);
      if (newline) {
        if (emphasize && pos === rows.length - 1) hint(node(body, 'span', 'break', '↵'), '此行有换行符');
        body = undefined;
        pos++;
      }
    }
  }
  if (!changes) {
    append(text, changes === null);
    return;
  }
  for (const c of changes) {
    if (key === 'local' ? c.added : c.removed) continue;
    append(c.value.join(''), c.added || c.removed);
  }
}

function updateNav() {
  const ids = targets(),
    pending = ids.filter((i) => blocks[i].open);
  $('progress').textContent = '已处理 ' + (ids.length - pending.length) + ' / ' + ids.length + ' · 剩余 ' + pending.length;
  $('progress').className = 'tinted ' + (pending.length ? (conflict ? 'danger' : 'warn') : 'success');
  $('nav').hidden = !ids.length;
  $('arrows').hidden = ids.length === 0;
  $('nextPending').disabled = !pending.length;
  $('prev').hidden = $('next').hidden = ids.length < 2;
  $('position').textContent = ids.indexOf(current) + 1 + ' / ' + ids.length;
  $('jumps').replaceChildren();
  // Keep the navigation usable for a long bibliography without creating
  // thousands of buttons. The arrows still visit every difference.
  const active = Math.max(0, ids.indexOf(current));
  const start = Math.max(0, Math.min(ids.length - 31, active - 15));
  if (start > 0) node($('jumps'), 'span', 'muted', '前 ' + start + ' 处');
  for (const i of ids.slice(start, start + 31)) {
    const b = blocks[i];
    const jump = button(
      $('jumps'),
      locationLabel(ranges[i]),
      () => go(i),
      'jump ' + (b.open ? (conflict ? 'danger' : 'warn') : 'success'),
      b.open ? 'issue' : 'check',
    );
    jump.dataset.index = i;
    if (i === current) jump.setAttribute('aria-current', 'location');
  }
  if (start + 31 < ids.length) node($('jumps'), 'span', 'muted', '后 ' + (ids.length - start - 31) + ' 处');
  $('apply').disabled = busy || pending.length > 0 || !blocks.length;
  $('undo').disabled = busy || !undo.length;
  $('redo').disabled = busy || !redo.length;
  $('allLocal').disabled = $('allRemote').disabled = busy;
  $('save').disabled = busy;
  for (const el of document.querySelectorAll('textarea')) el.readOnly = busy;
  $('chunks').inert = busy;
}
function go(i) {
  if (i < 0) return;
  current = i;
  const dest = $('chunk-' + i);
  if (!dest) return;
  if (dest.tagName === 'DETAILS') dest.open = true;
  updateNav();
  const btn = $('jumps').querySelector('[aria-current]');
  if (btn) btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  dest.focus({ preventScroll: true });
  dest.scrollIntoView({ block: 'start' });
}
function jump(at) {
  const ids = targets();
  const id = at ? ids.find((i) => matches(at, ranges[i])) : undefined;
  const next = id ?? ids.find((i) => blocks[i].open) ?? ids[0];
  if (next !== undefined) go(next);
}
function move(step) {
  const ids = targets();
  if (ids.length) go(ids[(ids.indexOf(current) + step + ids.length) % ids.length]);
}
function adjust(head, b, i) {
  const max = Math.max(...fields.map((k) => lines(b[k] ?? '').length));
  if (blocks.length === 1 && max <= 1) return;
  const details = node(head, 'details', 'adjust');
  node(details, 'summary', '', '调整范围');
  const tools = node(details, 'div', 'row');
  if (i) button(tools, '向上扩展', () => change(i, () => combine(i, -1)), 'outline');
  if (i + 1 < blocks.length) button(tools, '向下扩展', () => change(i, () => combine(i, 1)), 'outline');
  if (max > 1) {
    const label = node(tools, 'label', 'row', '从此处第');
    const n = node(label, 'input');
    n.type = 'number';
    n.min = '1';
    n.max = String(max - 1);
    n.value = '1';
    hint(n, '从当前区间第 1 行开始计数');
    button(
      tools,
      '行后拆分',
      () => {
        if (!n.reportValidity() || !n.value) return;
        change(i, () => {
          blocks.splice(i, 1, ...split(b, +n.value));
        });
      },
      'outline',
    );
  }
}
function fill(section, b, i, no) {
  const at = ranges[i];
  const head = node(section, 'div', 'row cardTitle');
  const title = node(head, 'h2', 'row');
  const prefix = conflict ? '冲突' : '差异';
  const status = node(head, 'span', 'tag');
  function state() {
    section.classList.toggle('pending', b.open);
    section.classList.toggle('resolved', !b.open);
    title.textContent = no ? prefix + ' ' + no : '上下文';
    icon(title, b.open ? 'issue' : 'check');
    status.textContent = b.open ? '待处理' : '已确认';
  }
  state();
  adjust(head, b, i);
  const grid = node(section, 'div', 'versions');
  const changes = differences(b);
  for (const [key, label, symbol] of [
    ['local', '本地文件', 'monitor'],
    ['remote', '网页文件', 'cloud'],
  ]) {
    const side = node(grid, 'div', 'version ' + key);
    const top = node(side, 'div', 'row versionTitle');
    icon(top, symbol);
    node(top, 'strong', '', label);
    node(top, 'span', 'where', rangeLabel(at[key]));
    button(
      top,
      key === 'local' ? (b.local ? '取本地' : '取本地（删除此行）') : (b.remote ? '取网页' : '取网页（删除此行）'),
      () =>
        change(i, () => {
          b.value = b[key];
          b.origin = key;
          b.open = false;
        }),
      'take',
    );
    source(node(side, 'div', 'source'), b[key], at[key].start, key, changes);
  }
  if (b.base) {
    const old = node(section, 'details', 'old');
    node(old, 'summary', '', '查看这段的共同旧稿');
    node(old, 'pre', '', b.base);
  }
  if (b.backup !== undefined) {
    const saved = node(section, 'div', 'version backup');
    const top = node(saved, 'div', 'row versionTitle');
    node(top, 'strong', '', '备份候选稿');
    button(top, b.backup ? '取备份' : '取备份（删除此行）', () => change(i, () => {
      b.value = b.backup; b.origin = 'backup'; b.open = false; b.reviewed = true;
    }), 'take');
    source(node(saved, 'div', 'source'), b.backup, 1, 'local');
  }
  const output = node(section, 'div', 'output');
  const controls = node(output, 'div', 'row');
  const label = node(controls, 'label', '', '合并结果');
  label.htmlFor = 'edit-' + i;
  const note = node(controls, 'span', 'muted');
  function showChoice() {
    note.textContent =
      b.value === b.local
        ? b.open
          ? '本地稿，可编辑'
          : '取自本地'
        : b.value === b.remote
          ? '取自网页'
          : '自定义内容';
  }
  showChoice();
  button(
    controls,
    '两者都保留',
    () =>
      change(i, () => {
        b.value = both(b.local, b.remote);
        b.origin = 'both';
        b.open = false;
      }),
    'outline',
  );
  button(controls, '两者都保留（网页在前）', () => change(i, () => {
    b.value = both(b.remote, b.local);
    b.origin = 'both';
    b.open = false;
  }), 'outline');
  const area = node(output, 'textarea');
  area.id = label.htmlFor;
  area.spellcheck = false;
  area.value = b.value;
  area.rows = Math.min(16, Math.max(3, lines(b.value).length + 1));
  area.setAttribute('aria-label', locationLabel(at) + ' 合并结果');
  const bottom = node(output, 'div', 'row confirm');
  const confirm = button(
    bottom,
    b.open ? '确认合并结果' : '重新审阅',
    () =>
      change(i, () => {
        b.open = !b.open;
      }),
    b.open ? 'primary' : 'outline',
  );
  // Keep an undo snapshot of the whole edit session in addition to native text undo.
  let editing = false;
  area.onblur = () => {
    editing = false;
  };
  area.oninput = () => {
    if (!editing) {
      remember();
      editing = true;
    }
    b.value = area.value;
    b.origin = 'custom';
    b.open = true;
    b.reviewed = true;
    current = i;
    confirm.textContent = '确认合并结果';
    confirm.className = 'primary';
    showChoice();
    state();
    updateNav();
    hidePreview();
    $('status').textContent = '正在保存…';
    clearTimeout(timer);
    timer = setTimeout(save, 250);
  };
}
function hidePreview() {
  $('result').textContent = assemble(blocks);
}
function isDifference(b) {
  return b.local !== b.remote || (b.backup !== undefined && (b.backup !== b.local || b.backup !== b.remote));
}
function compactGroup(parent, first, end, backupStarts) {
  const group = node(parent, 'section', 'compact-group');
  const head = node(group, 'div', 'row compact-head');
  node(head, 'strong', '', '连续差异 · ' + (end - first) + ' 行');
  function select(key) {
    change(first, () => {
      for (let i = first; i < end; i++) {
        const b = blocks[i];
        if (b[key] !== undefined) { b.value = b[key]; b.origin = key; b.open = false; b.reviewed = true; }
      }
    });
  }
  button(head, '本段取本地', () => select('local'), 'outline');
  button(head, '本段取网页', () => select('remote'), 'outline');
  if (blocks[first].backup !== undefined) button(head, '本段取备份', () => select('backup'), 'outline');
  for (let i = first; i < end; i++) {
    const b = blocks[i], at = ranges[i];
    const entry = node(group, 'section', 'compact-entry ' + (b.open ? 'pending' : 'resolved'));
    entry.id = 'chunk-' + i; entry.tabIndex = -1;
    const row = node(entry, 'div', 'compact-row' + (b.backup !== undefined ? ' with-backup' : ''));
    const sides = [ ['local', '本地', at.local], ['remote', '网页', at.remote] ];
    if (b.backup !== undefined) sides.push(['backup', '备份', { start: backupStarts[i], count: lines(b.backup).length }]);
    for (const [key, label, where] of sides) {
      const side = node(row, 'div', 'compact-side ' + key);
      const top = node(side, 'div', 'compact-meta');
      node(top, 'span', 'compact-number', label + ' · ' + rangeLabel(where));
      const take = button(top, b[key] ? '取' + label : '取' + label + '（删除）', () => change(i, () => {
        b.value = b[key]; b.origin = key; b.open = false; b.reviewed = true;
      }), 'outline compact-take');
      take.setAttribute('aria-label', locationLabel(at) + ' 取' + label);
      take.setAttribute('aria-pressed', String(!b.open && b.value === b[key]));
      const code = node(side, 'code', 'compact-code', b[key] ? b[key].replace(/\n$/, '') : '（此处没有内容）');
      if (!b[key]) code.classList.add('empty');
      if (b[key] && !b[key].endsWith('\n')) hint(code, '此内容末尾没有换行符');
    }
    const extra = node(entry, 'details', 'compact-extra');
    node(extra, 'summary', '', '展开编辑或保留两端内容');
    extra.ontoggle = () => {
      if (extra.open && extra.children.length === 1) fill(node(extra, 'div', 'card'), b, i, targets().indexOf(i) + 1);
    };
  }
}
function render() {
  hidePreview();
  ranges = locations(blocks);
  const parent = $('chunks');
  parent.replaceChildren();
  for (const b of blocks) if (b.open) b.reviewed = true;
  const groups = [];
  for (let i = 0; i < blocks.length;) {
    let end = i + 1;
    if (listed(blocks[i]) && isDifference(blocks[i]))
      while (end < blocks.length && listed(blocks[end]) && isDifference(blocks[end])) end++;
    if (end - i > 1) groups.push([i, end]);
    i = end;
  }
  $('layoutSwitch').hidden = !groups.length;
  $('compactView').setAttribute('aria-pressed', String(compactView));
  $('detailedView').setAttribute('aria-pressed', String(!compactView));
  const backupStarts = [];
  let backupLine = 1;
  for (const b of blocks) { backupStarts.push(backupLine); backupLine += lines(b.backup ?? '').length; }
  const byStart = new Map(groups.map((g) => [g[0], g]));
  let no = 0;
  const hasPending = blocks.some((b) => b.open);
  for (let i = 0; i < blocks.length;) {
    const b = blocks[i];
    const group = compactView && byStart.get(i);
    if (group) {
      compactGroup(parent, group[0], group[1], backupStarts);
      for (let k = i; k < group[1]; k++) if (listed(blocks[k])) no++;
      i = group[1];
      continue;
    }
    const same = equal(b), number = listed(b) ? ++no : 0;
    const fold = blocks.length > 1 && (!number || (!b.open && hasPending && current !== i));
    const section = node(parent, fold ? 'details' : 'section', fold ? 'fold' : 'card');
    section.id = 'chunk-' + i;
    section.tabIndex = -1;
    if (!fold) fill(section, b, i, number);
    else {
      const count = ranges[i].local.count;
      node(section, 'summary', '', same ? '相同内容 · ' + count + ' 行' : '已合并 · ' + locationLabel(ranges[i]));
      section.ontoggle = () => {
        if (section.open && section.children.length === 1) fill(node(section, 'div', 'card'), b, i, number);
      };
    }
    i++;
  }
  hidePreview();
  updateNav();
}
$('compactView').onclick = () => { compactView = true; render(); };
$('detailedView').onclick = () => { compactView = false; render(); };
$('undo').onclick = () => {
  const item = undo.pop();
  if (!item || busy) return;
  redo.push({ blocks: structuredClone(blocks), current });
  ({ blocks, current } = item);
  render();
  save();
  go(current);
};
$('redo').onclick = () => {
  const item = redo.pop();
  if (!item || busy) return;
  undo.push({ blocks: structuredClone(blocks), current });
  ({ blocks, current } = item);
  render();
  save();
  go(current);
};
for (const [id, key] of [['allLocal', 'local'], ['allRemote', 'remote'], ['allBackup', 'backup']]) {
  $(id).onclick = () => {
    if (busy) return;
    remember();
    for (const b of blocks) if ((b.open || b.reviewed || b.local !== b.remote || (b.backup !== undefined && b.backup !== b.local)) && b[key] !== undefined) {
      b.value = b[key]; b.origin = key; b.open = false; b.reviewed = true;
    }
    render(); save();
  };
}
$('save').onclick = save;
$('preview').onclick = () => {
  hidePreview();
  $('result').focus();
  $('resultPanel').scrollIntoView({ block: 'start' });
};
$('apply').onclick = () => {
  if (busy || !blocks.length || blocks.some((b) => b.open)) return;
  save();
  busy = true;
  updateNav();
  $('status').textContent = '正在核对版本…';
  api.postMessage({ kind: 'apply', blocks });
};
icon($('next'), 'right');
icon($('prev'), 'left');
icon($('undo'), 'undo');
$('prev').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('nextPending').onclick = () => {
  const pending = targets().filter((i) => blocks[i].open);
  const target = pending.find((i) => i > current) ?? pending[0];
  if (target !== undefined) go(target);
};
window.addEventListener('message', ({ data }) => {
  if (data.kind === 'init') {
    const names = data.title.split(/\s+↔\s+/);
    for (const [id, value] of [
      ['localPath', data.paths?.local ?? names[0] ?? ''],
      ['remotePath', data.paths?.remote ?? names[1] ?? ''],
    ]) {
      $(id).textContent = value;
      $(id).title = value;
    }
    blocks = data.blocks;
    conflict = data.conflict ?? (data.base !== undefined && blocks.some((b) => b.open));
    $('heading').textContent = data.restoring
      ? '恢复备份'
      : conflict
        ? '解决冲突'
        : data.base === undefined
          ? '首次对齐'
          : '审阅合并';
    if (data.previous !== undefined) {
      $('previous').hidden = false;
      $('old').textContent = data.previous;
    }
    if (data.base !== undefined) {
      $('basis').hidden = false;
      $('source').textContent = data.base;
    }
    $('allBackup').hidden = !data.restoring;
    current = blocks.findIndex((b) => b.open);
    render();
    if (data.at) jump(data.at);
    else if (targets().length) {
      current = targets()[0];
      updateNav();
    }
  } else if (data.kind === 'jump') {
    jump(data.at);
  } else if (data.kind === 'error') {
    busy = false;
    updateNav();
    $('status').textContent = data.message;
  } else if (data.kind === 'saved' && !busy) $('status').textContent = '草稿已保存';
});
api.postMessage({ kind: 'ready' });

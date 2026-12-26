import { expect, test, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { parts } from '../src/regions';

import { buildSync } from 'esbuild';
const script = buildSync({
  entryPoints: ['assets/review.js'],
  bundle: true,
  platform: 'browser',
  write: false,
}).outputFiles[0].text;
const html = readFileSync('src/review.ts', 'utf8').match(/const reviewBody = `([\s\S]*?)`/)[1];
let window;
afterEach(() => window?.close());
function view(review) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const sent = [];
  window = dom.window;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.structuredClone = structuredClone;
  window.acquireVsCodeApi = () => ({ postMessage: (m) => sent.push(structuredClone(m)), setState() {} });
  window.eval(script);
  const send = (data) => window.dispatchEvent(new window.MessageEvent('message', { data }));
  expect(sent[0].kind).toBe('ready');
  send({ kind: 'init', title: 'paper.tex', blocks: parts(review), base: review.base, previous: 'prior', restoring: review.target !== undefined });
  const find = (s) => window.document.querySelector(s);
  const click = (text, where = 'body') => {
    const btn = Array.from(find(where).querySelectorAll('button')).find((b) => b.textContent === text);
    expect(btn).toBeDefined();
    btn.click();
  };
  return { find, click, sent, send };
}
test('two conflicts include independently merged context, both need decisions', () => {
  const base = 'intro\n1\nfirst\n2\n3\nsecond\n4\nend\n';
  const local = base.replace('intro', 'local title').replace('first', 'A1').replace('second', 'A2');
  const remote = base.replace('first', 'B1').replace('second', 'B2').replace('end', 'remote end');
  const review = { local, remote, base };
  const blocks = parts(review);
  expect(blocks.filter((b) => b.open)).toHaveLength(4);
  for (const key of ['local', 'remote']) expect(blocks.map((b) => b[key]).join('')).toBe(review[key]);
  const { find, click, sent } = view(review);
  expect(Array.from(window.document.querySelectorAll('#jumps .jump'), (b) => b.textContent)).toEqual([
    '第 1 行',
    '第 3 行',
    '第 6 行',
    '第 8 行',
  ]);
  expect(find('#apply').disabled).toBe(true);
  click('取本地', '.pending');
  click('取网页', '.pending');
  expect(find('#apply').disabled).toBe(true);
  click('取本地', '.pending');
  click('取网页', '.pending');
  click('预览全文');
  expect(find('#result').textContent).toBe('local title\n1\nB1\n2\n3\nA2\n4\nremote end\n');
  click('应用到两端');
  click('应用到两端');
  expect(sent.filter((m) => m.kind === 'apply')).toHaveLength(1);
});
test('new pair: extend, split, undo, edit, confirm. No HTML execution', () => {
  const local = 'head\ntop\nleft\nbottom\nend\n',
    remote = local.replace('left', '<img src=x>');
  const { find, click, sent, send } = view({ local, remote });
  expect(find('img')).toBeNull();
  click('向上扩展', '.pending');
  click('向下扩展', '.pending');
  expect(find('.pending textarea').value).toBe('top\nleft\nbottom\n');
  click('行后拆分', '.pending');
  expect(sent.at(-1).blocks.filter((b) => b.open)).toHaveLength(2);
  click('撤销');
  const area = find('.pending textarea');
  area.focus();
  area.value = 'top\nedited\nbottom\n';
  area.dispatchEvent(new window.Event('input'));
  click('确认合并结果', '.pending');
  click('应用到两端');
  const decision = sent.at(-1);
  expect(decision.blocks.map((b) => b.local).join('')).toBe(local);
  expect(decision.blocks.map((b) => b.remote).join('')).toBe(remote);
  expect(decision.blocks.map((b) => b.value).join('')).toBe(local.replace('left', 'edited'));
  expect(find('#old').textContent).toBe('prior');
  send({ kind: 'error', message: '输入已变化' });
  expect(find('#status').textContent).toBe('输入已变化');
});
test('restoring a backup to an unaligned pair uses the selected content', () => {
  const { find, click } = view({ local: 'a', remote: 'b', target: 'backup' });
  click('预览全文');
  expect(find('#result').textContent).toBe('backup');
});
test('a long sentence has per-word highlights and identical one-based locations in both panes', () => {
  const before = 'context\n'.repeat(21);
  const { find, click, send } = view({
    base: before + 'original\n',
    local: before + 'shared words 本地文本\n',
    remote: before + 'shared words 云端文本\n',
  });
  expect(find('#jumps button').textContent).toBe('第 22 行');
  expect(find('.local .number').textContent).toBe('22');
  expect(find('.remote .number').textContent).toBe('22');
  expect(find('.local mark').textContent).toBe('本地');
  expect(find('.remote mark').textContent).toBe('云端');
  expect(find('.local code').textContent).toBe('shared words 本地文本');
  expect(find('.fold').open).toBe(false);
  expect(find('#progress').textContent).toBe('已处理 0 / 1 · 剩余 1');
  send({ kind: 'saved' });
  expect(find('#progress').textContent).toBe('已处理 0 / 1 · 剩余 1');
  click('取网页', '.pending');
  expect(find('#progress').textContent).toBe('已处理 1 / 1 · 剩余 0');
  expect(find('#apply').disabled).toBe(false);
  click('撤销');
  expect(find('#apply').disabled).toBe(true);
});
test('unequal line counts, direct jumps and next / previous navigation preserve the source offsets', () => {
  const { find, send } = view({ local: 'A\nB\ntogether\nC\n', remote: 'D\ntogether\nE\n' });
  expect(find('#jumps button').textContent).toBe('第 1 行');
  find('#next').click();
  expect(find('#jumps [aria-current]').textContent).toBe('本地 第 2 行 · 云端 第 1 行后');
  expect(window.document.activeElement.id).toBe('chunk-1');
  find('#prev').click();
  expect(window.document.activeElement.id).toBe('chunk-0');
  send({ kind: 'jump', at: { local: { start: 4, count: 1 }, remote: { start: 3, count: 1 } } });
  expect(window.document.activeElement.id).toBe('chunk-3');
});
test('a deletion marks a boundary, without assigning the following local line to the conflict', () => {
  const { find } = view({ base: 'a\nold\nb\n', local: 'a\nb\n', remote: 'a\nnew\nb\n' });
  expect(find('.local .where').textContent).toBe('第 1 行后');
  expect(find('.local .number')).toBeNull();
  expect(find('.remote .where').textContent).toBe('第 2 行');
});
test('sidebar puts conflicts first and routes the selected location separately from more actions', () => {
  const dom = new JSDOM('<main id="app"></main>', { runScripts: 'outside-only' });
  const sent = [];
  window = dom.window;
  window.acquireVsCodeApi = () => ({ postMessage: (msg) => sent.push(msg) });
  window.eval(
    buildSync({ entryPoints: ['assets/sidebar.js'], bundle: true, platform: 'browser', write: false })
      .outputFiles[0].text,
  );
  const model = {
    kind: 'model',
    state: '冲突',
    warning: 2,
    project: { name: 'paper', mode: '自动双向', minutes: 5, last: '13:41', next: '13:46' },
    files: [
      { local: 'notes.tex', cloud: 'notes.tex', status: '已一致', positions: [] },
      {
        local: '<img>.tex',
        cloud: 'main.tex',
        id: 'pair1',
        status: '冲突 · 请审阅',
        positions: ['第 2 行', '第 9–12 行'],
      },
    ],
  };
  window.dispatchEvent(new window.MessageEvent('message', { data: model }));
  const doc = window.document;
  expect(doc.querySelector('h2').textContent).toBe('2 处冲突');
  expect(doc.querySelector('article strong').textContent).toBe('<img>.tex');
  expect(doc.querySelector('img')).toBeNull();
  doc.querySelectorAll('.jump')[1].click();
  expect(sent.at(-1)).toMatchObject({ kind: 'action', name: 'open', id: 'pair1', index: 1 });
  doc.querySelector('.moreActions').click();
  expect(sent.at(-1)).toMatchObject({ kind: 'action', name: 'more', id: 'pair1' });
});

test('select individual lines, insertion and deletion with live preview and redo', () => {
  const local = 'start\nlocal one\nlocal two\nend\n';
  const remote = 'start\nremote one\nremote two\nextra\nend\n';
  const { find, click, sent } = view({ local, remote });
  expect(find('#progress').textContent).toBe('已处理 0 / 3 · 剩余 3');
  click('取本地', '.pending');
  click('取网页', '.pending');
  click('取网页', '.pending');
  expect(find('#result').textContent).toBe('start\nlocal one\nremote two\nextra\nend\n');
  click('撤销');
  expect(find('#apply').disabled).toBe(true);
  click('重做');
  expect(find('#apply').disabled).toBe(false);
  click('应用到两端');
  expect(sent.at(-1).blocks.map((b) => b.value).join('')).toBe('start\nlocal one\nremote two\nextra\nend\n');
});

test('backup restoration preserves all three sources and allows picking individual saved lines', () => {
  const review = { local: 'head\nlocal\nend\n', remote: 'head\nremote\nend\n', target: 'head\nbackup\nextra\nend\n' };
  const blocks = parts(review);
  expect(blocks.map((b) => b.local).join('')).toBe(review.local);
  expect(blocks.map((b) => b.remote).join('')).toBe(review.remote);
  expect(blocks.map((b) => b.backup).join('')).toBe(review.target);
  const { find, click } = view(review);
  expect(find('#result').textContent).toBe(review.target);
  click('取本地', '#chunk-1');
  expect(find('#result').textContent).toBe('head\nlocal\nextra\nend\n');
});

test('a selection with no final newline is separated from the next selected line', () => {
  const { find, click } = view({ local: 'local', remote: 'remote\nnew line' });
  click('取本地', '.pending');
  click('取网页', '.pending');
  expect(find('#result').textContent).toBe('local\nnew line');
});

test('two retained alternatives with no newline remain distinct and reversible', () => {
  const { find, click } = view({ local: 'first', remote: 'second' });
  click('两者都保留');
  expect(find('#result').textContent).toBe('first\nsecond');
  click('两者都保留（网页在前）');
  expect(find('#result').textContent).toBe('second\nfirst');
  click('撤销');
  expect(find('#result').textContent).toBe('first\nsecond');
});

test('compact consecutive rows provide independent choices and scope group actions', () => {
  const local = 'one\nlocal A\nlocal B\ncommon\nlocal C\nlocal D\nend\n';
  const remote = 'one\nremote A\nremote B\ncommon\nremote C\nremote D\nend\n';
  const { find, click } = view({ local, remote });
  expect(window.document.querySelectorAll('.compact-group')).toHaveLength(2);
  expect(window.document.querySelectorAll('.compact-entry')).toHaveLength(4);
  expect(find('#compactView').getAttribute('aria-pressed')).toBe('true');
  click('本段取网页', '.compact-group');
  expect(find('#progress').textContent).toBe('已处理 2 / 4 · 剩余 2');
  expect(find('#result').textContent).toBe('one\nremote A\nremote B\ncommon\nlocal C\nlocal D\nend\n');
  click('取本地', '#chunk-2');
  expect(find('#result').textContent).toBe('one\nremote A\nlocal B\ncommon\nlocal C\nlocal D\nend\n');
  click('详细');
  expect(find('#detailedView').getAttribute('aria-pressed')).toBe('true');
  expect(find('.compact-group')).toBeNull();
  click('紧凑');
  expect(window.document.querySelectorAll('.compact-group')).toHaveLength(2);
});

test('compact rows expand advanced editing only on request', () => {
  const { find } = view({ local: 'A\nB\n', remote: 'C\nD\n' });
  const details = find('#chunk-0 .compact-extra');
  expect(details.querySelector('textarea')).toBeNull();
  details.open = true;
  details.dispatchEvent(new window.Event('toggle'));
  expect(details.querySelector('textarea').value).toBe('A\n');
  expect(Array.from(details.querySelectorAll('button')).some((b) => b.textContent === '两者都保留')).toBe(true);
});

test('long consecutive differences keep navigation bounded and retain all line selections', () => {
  const local = Array.from({ length: 70 }, (_, i) => 'local ' + i + '\n').join('');
  const remote = Array.from({ length: 70 }, (_, i) => 'remote ' + i + '\n').join('');
  const { find, click } = view({ local, remote });
  expect(window.document.querySelectorAll('.compact-entry')).toHaveLength(70);
  expect(window.document.querySelectorAll('#jumps button')).toHaveLength(31);
  for (let i = 0; i < 40; i++) find('#next').click();
  expect(find('#position').textContent).toBe('41 / 70');
  expect(window.document.querySelectorAll('#jumps button')).toHaveLength(31);
  click('本段取网页');
  expect(find('#result').textContent).toBe(remote);
});

test('choosing a missing source line deletes the other side without deleting adjacent text', () => {
  const local = 'head\nend\n', remote = 'head\ninserted\nend\n';
  const { find, click } = view({ local, remote });
  click('取本地（删除此行）', '.pending');
  expect(find('#result').textContent).toBe(local);
  expect(find('#apply').disabled).toBe(false);
});

test('next pending skips reviewed differences and wraps around', () => {
  const { find, click } = view({ local: 'A\nB\nC\n', remote: 'X\nY\nZ\n' });
  expect(find('#progress').textContent).toBe('已处理 0 / 3 · 剩余 3');
  click('取本地', '#chunk-1');
  expect(find('#progress').textContent).toBe('已处理 1 / 3 · 剩余 2');
  click('下一处待处理');
  expect(window.document.activeElement.id).toBe('chunk-2');
  click('下一处待处理');
  expect(window.document.activeElement.id).toBe('chunk-0');
  click('取本地', '#chunk-0');
  click('取网页', '#chunk-2');
  expect(find('#progress').textContent).toBe('已处理 3 / 3 · 剩余 0');
  expect(find('#nextPending').disabled).toBe(true);
});

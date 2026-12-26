import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { expect, test } from 'vitest';

async function page() {
  const source = await readFile('src/assets/panel.ts', 'utf8');
  const body = /export const transferBody = `([\s\S]*?)`;/.exec(source)?.[1];
  if (!body) throw Error('未找到传输页面。');
  const script = (await build({ entryPoints: ['assets/transfer.js'], bundle: true, write: false, platform: 'browser' })).outputFiles[0].text;
  const dom = new JSDOM(body, { runScripts: 'dangerously' }), sent = [];
  dom.window.acquireVsCodeApi = () => ({ postMessage: (message) => sent.push(message) });
  dom.window.eval(script);
  const update = (state) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { kind: 'state', state } }));
  const click = (id) => dom.window.document.getElementById(id).click();
  const element = (id) => dom.window.document.getElementById(id);
  return { dom, sent, update, click, element };
}

const base = {
  project: 'project', site: 'https://www.overleaf.com', connection: '浏览器', root: '/paper',
  direction: 'upload', listing: { files: [{ path: '正文/图.png', size: 120 }], folders: ['', '正文'] },
  sourceLabel: '', targetLabel: '', remoteTarget: '', localTarget: '', notice: '', busy: false, backup: false,
};

test('upload and download controls send choices while the user sees the actual destination', async () => {
  const ui = await page();
  expect(ui.sent.at(-1)).toEqual({ kind: 'ready' });
  ui.update(base);
  expect(ui.element('project').textContent).toContain('project');
  expect(ui.element('remoteTarget').options[0].textContent).toBe('项目根目录');
  ui.click('chooseFiles'); expect(ui.sent.at(-1)).toEqual({ kind: 'chooseFiles' });
  ui.click('chooseFolder'); expect(ui.sent.at(-1)).toEqual({ kind: 'chooseFolder' });
  ui.click('download'); expect(ui.sent.at(-1)).toEqual({ kind: 'direction', value: 'download' });
  ui.update({ ...base, direction: 'download' });
  expect(ui.element('remoteSource').hidden).toBe(false);
  const check = ui.element('remoteFiles').querySelector('input'); check.checked = true;
  check.dispatchEvent(new ui.dom.window.Event('change'));
  ui.click('selectRemoteFiles');
  expect(ui.sent.at(-1)).toEqual({ kind: 'remoteFiles', paths: ['正文/图.png'] });
  ui.click('chooseTarget'); expect(ui.sent.at(-1)).toEqual({ kind: 'chooseTarget' });
  ui.element('remoteSourceFolder').value = '正文'; ui.click('selectRemoteFolder');
  expect(ui.sent.at(-1)).toEqual({ kind: 'remoteFolder', path: '正文' });
  ui.dom.window.close();
});

test('conflicts require a decision and paired files cannot be selected for overwrite', async () => {
  const ui = await page();
  ui.update({ ...base, plan: { id: 'p', direction: 'upload', target: '', warnings: [], items: [
    { id: 'one', source: '/local/<img>.png', target: 'fig/a.png', size: 100, selected: true, action: 'skip', status: 'conflict' },
    { id: 'two', source: '/local/paper.tex', target: 'main.tex', size: 50, selected: true, action: 'skip', status: 'protected' },
  ] } });
  const rows = ui.element('planItems').querySelectorAll('.row');
  expect(rows.length).toBe(2);
  expect(rows[0].querySelector('img')).toBeNull();
  expect(rows[1].querySelector('input[type=checkbox]').disabled).toBe(true);
  expect(rows[1].querySelector('input[type=text]')).not.toBeNull();
  expect(rows[0].querySelector('select').value).toBe('');
  expect(ui.element('backup').checked).toBe(false);
  const select = rows[0].querySelector('select'); select.value = 'replace';
  select.dispatchEvent(new ui.dom.window.Event('change'));
  expect(ui.sent.at(-1)).toEqual({ kind: 'decide', id: 'one', action: 'replace' });
  const rename = rows[0].querySelector('input[type=text]'); rename.value = 'other.png';
  [...rows[0].querySelectorAll('button')].find((b) => b.textContent === '修改目标名').click();
  expect(ui.sent.at(-1)).toEqual({ kind: 'decide', id: 'one', action: 'rename', name: 'other.png' });
  [...rows[1].querySelectorAll('button')].find((b) => b.textContent === '前往文本同步').click();
  expect(ui.sent.at(-1)).toEqual({ kind: 'review' });
  ui.dom.window.close();
});

test.each(['upload', 'download'])('bulk duplicate actions cover the entire %s plan even with search applied', async (direction) => {
  const ui = await page();
  const items = [
    { id: 'one', source: '/local/one.png', target: 'one.png', selected: true, action: 'skip', status: 'conflict', conflict: 'existing' },
    { id: 'two', source: '/local/two.pdf', target: 'two.pdf', selected: true, action: 'skip', status: 'conflict', conflict: 'existing' },
    { id: 'new', source: '/local/new.png', target: 'new.png', selected: true, action: 'transfer', status: 'pending' },
    { id: 'paired', source: '/local/main.tex', target: 'main.tex', selected: true, action: 'skip', status: 'protected' },
    { id: 'same', source: '/local/same.png', target: 'same.png', selected: true, action: 'skip', status: 'conflict', conflict: 'batch' },
    { id: 'skipped', source: '/local/skipped.png', target: 'skipped.png', selected: false, action: 'skip', status: 'skipped' },
  ];
  const state = { ...base, direction, plan: { id: 'p', direction, target: '', warnings: [], items } };
  ui.update(state);
  const search = ui.element('planSearch');
  search.value = 'one.png'; search.dispatchEvent(new ui.dom.window.Event('input'));
  expect(ui.element('planItems').querySelectorAll('.row')).toHaveLength(1);
  ui.click('skipDuplicates');
  expect(ui.sent.at(-1)).toEqual({ kind: 'batchDuplicates', action: 'skip' });
  ui.click('replaceDuplicates');
  expect(ui.sent.at(-1)).toEqual({ kind: 'batchDuplicates', action: 'replace' });
  ui.click('skipAll');
  expect(ui.sent.at(-1)).toEqual({ kind: 'batch', action: 'skip', ids: ['one'] });
  ui.update({ ...state, busy: true });
  expect(ui.element('skipDuplicates').disabled).toBe(true);
  expect(ui.element('replaceDuplicates').disabled).toBe(true);
  ui.update({ ...state, plan: { ...state.plan, items: items.slice(2) } });
  expect(ui.element('skipDuplicates').disabled || ui.element('duplicates').hidden).toBe(true);
  expect(ui.element('replaceDuplicates').disabled || ui.element('duplicates').hidden).toBe(true);
  ui.dom.window.close();
});

test('duplicate sources cannot be batch overwritten and failures are rechecked before retry', async () => {
  const ui = await page();
  ui.update({ ...base, plan: { id: 'p', direction: 'upload', target: '', warnings: [], items: [
    { id: 'one', source: '/local/a/same.png', target: 'same.png', selected: true, action: 'skip', status: 'conflict', conflict: 'batch', message: '所选文件的目标名称重复，请改名或跳过。' },
    { id: 'two', source: '/local/b/same.png', target: 'same.png', selected: true, action: 'skip', status: 'conflict', conflict: 'batch', message: '所选文件的目标名称重复，请改名或跳过。' },
    { id: 'three', source: '/local/network.png', target: 'network.png', selected: false, action: 'skip', status: 'failed', message: '连接失败。' },
    { id: 'done', source: '/local/done.png', target: 'done.png', selected: true, action: 'transfer', status: 'success' },
  ] } });
  const rows = ui.element('planItems').querySelectorAll('.row');
  expect([...rows[0].querySelector('select').options].some((o) => o.value === 'replace')).toBe(false);
  expect(ui.element('summary').textContent).toContain('0 项');
  expect(ui.element('execute').disabled).toBe(true);
  rows[2].querySelectorAll('button')[1].click();
  expect(ui.sent.at(-1)).toEqual({ kind: 'retry', id: 'three' });
  ui.click('retry'); expect(ui.sent.at(-1)).toEqual({ kind: 'retry' });
  ui.click('replaceAll'); expect(ui.sent.at(-1)).toEqual({ kind: 'batch', action: 'replace', ids: [] });
  ui.dom.window.close();
});

test('uncertain writes remain visible after reopening and require explicit verification', async () => {
  const ui = await page();
  ui.update({ ...base, uncertain: [{ id: 'receipt', direction: 'upload', local: '/paper/plot.png', remote: 'fig/plot.png', time: 1700000000000 }] });
  expect(ui.element('uncertainSection').hidden).toBe(false);
  expect(ui.element('uncertainItems').textContent).toContain('fig/plot.png');
  [...ui.element('uncertainItems').querySelectorAll('button')].find((button) => button.textContent === '核验结果').click();
  expect(ui.sent.at(-1)).toEqual({ kind: 'verify', id: 'receipt' });
  ui.update({ ...base, uncertain: [] });
  expect(ui.element('uncertainSection').hidden).toBe(true);
  ui.dom.window.close();
});

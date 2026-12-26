import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

test('both Git and browser project rows display optional counts without changing status', async () => {
  const script = (await build({ entryPoints: ['assets/sidebar.js'], bundle: true, write: false, platform: 'browser' })).outputFiles[0].text;
  const dom = new JSDOM('<main id="app"></main>', { runScripts: 'dangerously' });
  dom.window.acquireVsCodeApi = () => ({ postMessage() {}, setState() {} });
  dom.window.eval(script);
  const send = (data) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data }));
  const git = { id: 'a', local: 'main.tex', cloud: 'main.tex', status: '首次待对齐', positions: [], differenceLines: 3 };
  send({ kind: 'model', state: '已检查', project: { name: 'P', id: 'p', mode: '仅检查', minutes: 5 }, files: [git] });
  expect(dom.window.document.querySelector('.file').textContent).toContain('首次待对齐');
  expect(dom.window.document.querySelector('.file').textContent).toContain('3 行差异');
  const browserRow = { local: 'main.bib', path: 'main.bib', documentId: 'd', status: '首次不同 · 请审阅', kind: 'first', differenceLines: 4 };
  send({ kind: 'model', browser: { connected: true, state: '已检查', detail: '', project: {
    configured: true, projectId: 'p', site: 'https://www.overleaf.com', mode: '仅检查', rows: [browserRow],
  } } });
  expect(dom.window.document.querySelector('.file').textContent).toContain('首次不同');
  expect(dom.window.document.querySelector('.file').textContent).toContain('4 行差异');
  browserRow.differenceLines = null;
  send({ kind: 'model', browser: { connected: true, state: '已检查', detail: '', project: {
    configured: true, projectId: 'p', site: 'https://www.overleaf.com', mode: '仅检查', rows: [browserRow],
  } } });
  expect(dom.window.document.querySelector('.file').textContent).toContain('差异行数未统计');
  dom.window.close();
});

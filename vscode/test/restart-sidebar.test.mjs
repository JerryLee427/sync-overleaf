import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

test('recovery is reachable from browser problems, Git problems and disconnect without losing diagnostics', async () => {
  const script = (await build({ entryPoints: ['assets/sidebar.js'], bundle: true, write: false, platform: 'browser' })).outputFiles[0].text;
  const dom = new JSDOM('<main id="app"></main>', { runScripts: 'dangerously' });
  const sent = [];
  dom.window.acquireVsCodeApi = () => ({ postMessage: (message) => sent.push(message) });
  dom.window.eval(script);
  const send = (model) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { kind: 'model', ...model } }));
  const pressRestart = () => {
    const buttons = [...dom.window.document.querySelectorAll('button')];
    const restart = buttons.find((button) => button.textContent === '重新开始');
    expect(restart).toBeDefined();
    restart.click();
    expect(sent.at(-1)).toMatchObject({ kind: 'action', name: 'restart' });
  };
  send({ browser: { connected: true, state: '需重新检查', detail: '未捕获编辑器生命周期', project: {
    configured: true, projectId: 'p', mode: '仅检查', rows: [{ local: 'a.tex', path: 'a.tex', documentId: 'a', kind: 'hold', status: '待核验' }],
  } } });
  expect(dom.window.document.querySelector('details').textContent).toContain('未捕获编辑器生命周期');
  expect(dom.window.document.querySelector('details').open).toBe(false);
  [...dom.window.document.querySelectorAll('button')].find((button) => button.textContent === '重新连接').click();
  expect(sent.at(-1)).toMatchObject({ kind: 'action', name: 'browserDisconnect', id: 'reconnect' });
  pressRestart();
  send({ state: '无法恢复绑定', issue: '上次同步尚待核对', project: { name: 'P', id: 'p', mode: '仅检查', minutes: 5 }, files: [] });
  pressRestart();
  send({ state: '浏览器已断开', issue: '请重新连接' });
  pressRestart();
  dom.window.close();
});

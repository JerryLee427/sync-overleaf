import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function sidebar() {
  const script = (await build({ entryPoints: ['assets/sidebar.js'], bundle: true, write: false, platform: 'browser' })).outputFiles[0].text;
  const dom = new JSDOM('<main id="app"></main>', { runScripts: 'dangerously' });
  const sent = [];
  dom.window.acquireVsCodeApi = () => ({ postMessage: (message) => sent.push(message) });
  dom.window.eval(script);
  const send = (model) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { kind: 'model', ...model } }));
  const find = (label) => [...dom.window.document.querySelectorAll('button')].find((button) => button.textContent === label);
  return { dom, sent, send, find };
}

test('welcome actions explain their purpose outside the buttons and retain their actions', async () => {
  const { dom, sent, send, find } = await sidebar();
  const description = (label, action) => {
    const button = find(label);
    expect(button).toBeDefined();
    const id = button.getAttribute('aria-describedby');
    expect(id).toBeTruthy();
    const text = dom.window.document.getElementById(id);
    expect(text?.textContent.trim()).toBeTruthy();
    expect(button.contains(text)).toBe(false);
    expect(button.nextElementSibling).toBe(text);
    button.click();
    expect(sent.at(-1)).toMatchObject({ kind: 'action', name: action });
    return text.textContent;
  };

  for (const model of [{ state: '' }, { state: '浏览器已断开' }, { state: '', issue: '连接失败' }]) {
    send(model);
    expect(description('浏览器连接项目', 'browserProject')).toMatch(/Chrome|浏览器/);
    const git = description('Overleaf Git / ZIP', 'connect');
    expect(git).toMatch(/Git/);
    expect(git).toMatch(/会员/);
    expect(git).toMatch(/ZIP/);
    expect(git).toMatch(/手动/);
    description('管理绑定', 'bindings');
    description('备份管理', 'backups');
    if (model.state || model.issue) description('重新开始', 'restart');
  }

  send({ state: '已连接', project: { name: 'P', id: 'p', mode: '仅检查', minutes: 5 }, files: [] });
  expect(find('管理绑定').getAttribute('aria-describedby')).toBeNull();
  expect(find('备份管理').getAttribute('aria-describedby')).toBeNull();
  dom.window.close();
});

test('both connection modes expose switching while keeping busy or unsupported sessions protected', async () => {
  const { dom, sent, send, find } = await sidebar();
  const git = { state: '待核验', project: { name: 'P', id: 'p', mode: '仅检查', minutes: 5, pending: true }, files: [] };
  send(git);
  expect(find('切换到浏览器连接').disabled).toBe(false);
  find('切换到浏览器连接').click();
  expect(sent.at(-1)).toMatchObject({ kind: 'action', name: 'browserProject' });
  send({ ...git, state: '同步中…' });
  expect(find('切换到浏览器连接').disabled).toBe(true);

  const browser = { connected: true, state: '需重新检查', detail: '等待核验', source: 'Overleaf 官网',
    project: { configured: true, projectId: 'p', mode: '仅检查', rows: [{ local: 'a.tex', path: 'a.tex', documentId: 'a', kind: 'hold', status: '待核验' }] } };
  send({ browser });
  expect(find('切换到 Overleaf Git').disabled).toBe(false);
  find('切换到 Overleaf Git').click();
  expect(sent.at(-1)).toMatchObject({ kind: 'action', name: 'connect' });
  send({ browser: { ...browser, busy: true } });
  expect(find('切换到 Overleaf Git').disabled).toBe(true);
  send({ browser: { ...browser, source: '第三方平台' } });
  expect(find('切换到 Overleaf Git')).toBeUndefined();

  send({ browser: { ...browser, project: undefined, local: 'a.tex', remote: 'a.tex' } });
  expect(find('切换到 Overleaf Git').disabled).toBe(false);
  send({ browser: { ...browser, connected: false } });
  expect(find('切换到 Overleaf Git')).toBeUndefined();
  dom.window.close();
});

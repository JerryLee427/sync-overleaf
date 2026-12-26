import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const pair = { local: 'paper.tex', path: 'main.tex', documentId: 'a'.repeat(24) };
const data = { source: 'Overleaf', project: '测试项目', locals: [pair.local], files: [pair],
  pairs: [pair], excluded: [], filtered: 0, allowEmpty: true, canExclude: true, types: ['tex'] };

test('the zero-pair explanation appears only where empty pairings are allowed', () => {
  const source = readFileSync('src/pairing.ts', 'utf8');
  const body = source.match(/export const pairingBody = `([\s\S]*?)`;/)?.[1];
  expect(body).toBeTruthy();
  const dom = new JSDOM('<!doctype html>' + body, { runScripts: 'dangerously' });
  const messages = [];
  dom.window.acquireVsCodeApi = () => ({ postMessage: (message) => messages.push(message) });
  dom.window.eval(readFileSync('assets/pairing.js', 'utf8'));
  const init = (value) => dom.window.dispatchEvent(new dom.window.MessageEvent('message',
    { data: { kind: 'init', data: value } }));
  init(data);
  const document = dom.window.document, hint = document.getElementById('empty-hint');
  expect(hint.hidden).toBe(false);
  expect(hint.textContent).toMatch(/首次连接.*清空配对.*保存配对/);
  expect(hint.textContent).toMatch(/已有.*无需清空.*文件传输/);
  expect(document.querySelectorAll('#pairs .pair-row')).toHaveLength(1);
  document.getElementById('clear').click();
  expect(document.getElementById('save').disabled).toBe(false);
  document.getElementById('save').click();
  expect(messages.at(-1)).toMatchObject({ kind: 'save', pairs: [] });
  init({ ...data, pairs: [], allowEmpty: false });
  expect(hint.hidden).toBe(true);
  expect(document.getElementById('save').disabled).toBe(true);
  dom.window.close();
});

test('the confirmation explains zero pairs and explicitly warns about saved pairs', async () => {
  const bundle = await build({
    entryPoints: ['src/pairing.ts'], bundle: true, write: false, platform: 'node', format: 'cjs',
    plugins: [{
      name: 'vscode-stub',
      setup(builder) {
        builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'stub' }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () =>
          ({ contents: 'module.exports=globalThis.__pairingHintVscode', loader: 'js' }));
      },
    }],
  });
  let receive, dispose, answer, warning;
  const notices = [];
  const view = {
    cspSource: 'test:', asWebviewUri: (uri) => uri,
    onDidReceiveMessage: (listener) => { receive = listener; return { dispose() {} }; },
    postMessage: async (message) => { notices.push(message); },
  };
  const panel = {
    webview: view, onDidDispose: (listener) => { dispose = listener; },
    dispose: () => dispose(),
  };
  globalThis.__pairingHintVscode = {
    ViewColumn: { Active: 1 },
    Uri: { joinPath: (...parts) => parts.join('/') },
    window: {
      createWebviewPanel: () => panel,
      showWarningMessage: async (title, options, ...actions) => {
        warning = { title, detail: options.detail, actions };
        return answer;
      },
    },
  };
  const module = { exports: {} };
  try {
    new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
      module, module.exports, createRequire(import.meta.url));
    const result = module.exports.pairing('root', data);
    const request = { kind: 'save', pairs: [], excluded: [], types: ['tex'] };
    await receive(request);
    expect(warning.title).toBe('暂不配对文本文件？');
    expect(warning.detail).toMatch(/原有的 1 对配对将被清空/);
    expect(warning.detail).toMatch(/已保存的配对会被解除/);
    expect(warning.detail).toMatch(/已有配对无需清空也能使用文件传输/);
    expect(warning.actions).toEqual(['保存配对']);
    expect(notices.at(-1)).toMatchObject({ kind: 'notice' });
    expect(data.pairs).toEqual([pair]);
    answer = '保存配对';
    await receive(request);
    expect(await result).toMatchObject({ pairs: [], excluded: [] });
  } finally {
    delete globalThis.__pairingHintVscode;
  }
});

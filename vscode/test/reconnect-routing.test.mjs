import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

test('sidebar routes reconnect intent to the existing disconnect command', async () => {
  const bundle = await build({
    entryPoints: ['src/sidebar.ts'], bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['vscode', './locations', './regions', './webview', './wizard', './difference-lines'],
  });
  const sent = [];
  const disposable = { dispose() {} };
  const vscode = {
    EventEmitter: class { event = () => disposable; fire() {} },
    ThemeColor: class {}, OverviewRulerLane: { Right: 1 }, Uri: { joinPath() { return {}; } },
    window: {
      visibleTextEditors: [], createTextEditorDecorationType() { return disposable; },
      registerWebviewViewProvider() { return disposable; }, onDidChangeVisibleTextEditors() { return disposable; },
    },
    workspace: { onDidChangeTextDocument() { return disposable; } },
    languages: { registerCodeLensProvider() { return disposable; } },
    commands: { async executeCommand(...args) { sent.push(args); } },
  };
  const modules = {
    vscode, './locations': {}, './regions': {},
    './webview': { page: () => '', resources: () => ({}) },
    './wizard': { modes: {} }, './difference-lines': {},
  };
  const output = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(output, output.exports, (name) => modules[name] ?? require(name));
  let handle;
  const context = { extensionUri: {}, subscriptions: [] };
  const sidebar = new output.exports.Sidebar(context, async () => {});
  let model;
  sidebar.resolveWebviewView({ webview: {
    postMessage(message) { model = message; },
    onDidReceiveMessage(callback) { handle = callback; return disposable; },
  }, onDidDispose() {} });
  sidebar.folder = { relative: 'manuscript', invalid: true };
  await handle({ kind: 'ready' });
  expect(model.folder).toEqual({ relative: 'manuscript', invalid: true });
  await handle({ kind: 'action', name: 'selectFolder', id: '/untrusted' });
  expect(sent.at(-1)).toEqual(['overleafSync.selectFolder']);
  await handle({ kind: 'action', name: 'browserDisconnect', id: 'reconnect' });
  expect(sent.at(-1)).toEqual(['overleafSync.browserDisconnect', 'reconnect']);
  await handle({ kind: 'action', name: 'browserDisconnect' });
  expect(sent.at(-1)).toEqual(['overleafSync.browserDisconnect']);
  await handle({ kind: 'action', name: 'restart' });
  expect(sent.at(-1)).toEqual(['overleafSync.restart']);
});

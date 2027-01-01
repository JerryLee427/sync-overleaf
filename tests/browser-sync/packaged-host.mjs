import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { memoryTrust } from './connect-fixture.mjs';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const noop = () => {};

// Host boundary only. The entire packaged activate(), command handlers, diff
// provider, file IO, WebSocket server and checks run unmodified.
export async function host(root, home, script, bindingId, saved = {}) {
  const commands = new Map(),
    errors = [],
    warnings = [],
    infos = [],
    subscriptions = [],
    invoked = [],
    diffs = [],
    docs = [],
    workspaceState = saved.workspaceState ?? new Map(bindingId ? [['overleafSync.binding', bindingId]] : []),
    secrets = saved.secrets ?? new Map();
  let sidebar,
    pick,
    selectPair = () => undefined,
    selectDirection = () => 'skip',
    heldPair,
    heldCompare,
    heldReview,
    clipboard = '',
    clipboardReads = 0,
    clipboardWrites = 0,
    confirm = ({label}) => label,
    provider,
    accept = true;
  const uri = (o) => ({ ...o, toString: () => o.scheme + ':' + o.path });
  const mock = {
    QuickPickItemKind: { Separator: -1 },
    ThemeColor: class {},
    StatusBarAlignment: { Left: 1 },
    OverviewRulerLane: { Right: 1 },
    ViewColumn: { Active: 1 },
    EventEmitter: class {
      fire() {}
    },
    Uri: { from: uri, joinPath: (_, ...parts) => uri({ scheme: 'file', path: parts.join('/') }) },
    languages: { registerCodeLensProvider: noop },
    env: {
      clipboard: {
        readText: async () => { clipboardReads++; return clipboard; },
        writeText: async (s) => {
          clipboardWrites++;
          clipboard = s;
        },
      },
    },
    window: {
      createWebviewPanel: (type) => {
        assert.ok(['overleafSync.compare', 'overleafSync.pairing', 'overleafSync.review'].includes(type), type);
        let receive, onDispose, disposed = false;
        const panel = {
          webview: {
            cspSource: 'test:',
            asWebviewUri: (value) => value,
            onDidReceiveMessage: (fn) => { receive = fn; return { dispose: noop }; },
            postMessage: async (message) => {
              if (type === 'overleafSync.review') {
                if (heldReview?.dispatch) await heldReview.dispatch(message);
                return true;
              }
              if (message.kind !== 'init') return true;
              const data = message.data;
              if (type === 'overleafSync.compare') {
                assert.equal(typeof data.local, 'string');
                assert.equal(typeof data.remote, 'string');
                diffs.push([data.local, data.remote, data.status, data]);
                if (data.decide || data.acknowledge) {
                  const decision = data.acknowledge ? 'skip' : selectDirection(data);
                  if (decision === 'hold') heldCompare = { receive, panel, data };
                  else setImmediate(() => decision === undefined ? panel.dispose() : receive({ kind: 'decide', decision }));
                }
              } else {
                const selected = selectPair(data);
                if (selected === 'hold') heldPair = { receive, panel, data };
                else setImmediate(() => receive(selected ? { kind: 'save', ...selected } : { kind: 'cancel' }));
              }
              return true;
            },
            set html(html) {
              if (type === 'overleafSync.review') {
                heldReview = { receive, panel, html, dispatch: undefined };
              } else queueMicrotask(() => !disposed && receive({ kind: 'ready' }));
            },
          },
          onDidDispose: (fn) => { onDispose = fn; },
          dispose: () => { if (!disposed) { disposed = true; onDispose?.(); } },
        };
        return panel;
      },
      createStatusBarItem: () => ({ show: noop, hide: noop }),
      createTextEditorDecorationType: noop,
      registerWebviewViewProvider: (_, value) => (sidebar = value),
      visibleTextEditors: [],
      onDidChangeVisibleTextEditors: noop,
      showQuickPick: async (items, opt) => (pick ? pick(items, opt) : items[0]),
      showInformationMessage: async (message, opt, label) => {
        infos.push({ message, opt, label });
        return message === '确认浏览器连接' ? confirm({message, options: opt, label}) : label;
      },
      showWarningMessage: async (message, opt, label) => {
        warnings.push({ message, opt, label });
        if (message === '确认浏览器连接') return confirm({message, options: opt, label});
        return accept ? label : undefined;
      },
      showErrorMessage: async (e) => {
        errors.push(e);
      },
    },
    workspace: {
      textDocuments: docs,
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
      isTrusted: true,
      onDidCloseTextDocument: noop,
      onDidChangeTextDocument: noop,
      registerTextDocumentContentProvider: (_, p) => {
        provider = p;
      },
    },
    commands: {
      registerCommand: (name, fn) => commands.set(name, fn),
      executeCommand: async (name) => {
        assert.equal(name, 'overleafSync.files.focus');
        invoked.push(name);
      },
    },
  };
  const exports = {};
  const mod = { exports };
  const { compileFunction } = await import('node:vm');
  compileFunction(script, ['require', 'module', 'exports'])(
    (s) => (s === 'vscode' ? mock : require(s)),
    mod,
    exports,
  );
  await mod.exports.activate({
    subscriptions,
    extensionUri: uri({ scheme: 'file', path: '/extension' }),
    workspaceState: { get: (key) => workspaceState.get(key), update: async (key, value) => { workspaceState.set(key, value); } },
    secrets: memoryTrust(secrets),
    globalStorageUri: { fsPath: home },
  });
  return {
    diffs,
    errors,
    warnings,
    infos,
    invoked,
    docs,
    workspaceState,
    secrets,
    confirm: (fn) => { confirm = fn; },
    seedClipboard: (value) => { clipboard = value; },
    clipboardReads: () => clipboardReads,
    clipboardWrites: () => clipboardWrites,
    close: () => {
      for (const item of subscriptions.splice(0).reverse()) item?.dispose?.();
    },
    accept: (value) => {
      accept = value;
    },
    clip: () => clipboard,
    settings: () => commands.get('overleafSync.settings')(),
    run: (cmd, arg) => commands.get('overleafSync.browser' + cmd)(arg),
    runRaw: (cmd, arg) => commands.get('overleafSync.' + cmd)(arg),
    pick: (fn) => (pick = fn),
    pairing: (fn) => { heldPair = undefined; selectPair = fn; },
    direction: (fn) => { heldCompare = undefined; selectDirection = fn; },
    heldPair: () => heldPair,
    heldCompare: () => heldCompare,
    heldReview: () => heldReview,
    model: () => sidebar.browser,
  };
}

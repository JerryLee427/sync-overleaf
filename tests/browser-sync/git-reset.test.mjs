import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import * as childProcess from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { unzipSync } = require('fflate');
const version = require('./package.json').version;
const noop = () => {};
const disposable = () => ({ dispose: noop });
const sha = (text) => createHash('sha256').update(text).digest('hex');
const record = (value) => { const data = JSON.stringify(value); return JSON.stringify({ version: 1, data, hash: sha(data) }); };
const isolatedGit = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|VSCODE_GIT_|SSH_ASKPASS)/i.test(key))),
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false',
});
async function until(predicate, label) {
  for (let i = 0; i < 500; i++) { if (await predicate()) return; await delay(20); }
  assert.fail('Timed out: ' + label);
}

// The actual VSIX extension host handles the prompts, archives and review.
// Git transport is confined to this test's bare repository.
test('packaged Git restart preserves an uncertain receipt and requires a new review', { timeout: 45000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-packaged-git-restart-')));
  const bare = join(temp, 'remote.git'), collaborator = join(temp, 'collaborator');
  const root = join(temp, 'paper'), storage = join(temp, 'storage');
  const id = 'abcdef012345abcdef012345', oldPair = randomUUID();
  const git = (cwd, ...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, stdio: 'pipe', env: isolatedGit() });
  const remote = () => git(temp, '--git-dir=' + bare, 'show', 'main:main.tex').toString();
  const subscriptions = [], panels = [], warnings = [], errors = [], notices = [];
  let selected = 'cancel', manageStep = 0;
  const workspaceState = new Map([['overleafSync.binding', id]]);
  try {
    git(temp, 'init', '--bare', '-q', '-b', 'main', bare);
    git(temp, 'clone', '-q', bare, collaborator);
    await mkdir(root);
    await writeFile(join(root, 'main.tex'), 'local change\n');
    await writeFile(join(collaborator, 'main.tex'), 'remote change\n');
    git(collaborator, 'add', '--', 'main.tex');
    git(collaborator, 'commit', '-qm', 'initial');
    git(collaborator, 'push', '-q', 'origin', 'main');
    const old = {
      version: 1, project: id, root,
      pairs: [{ id: oldPair, local: 'main.tex', cloud: 'main.tex', base: 'old common text\n' }],
      mode: 'auto', minutes: 1440, paused: true, needsAuth: true,
      pending: { id: randomUUID(), time: Date.now() - 60000, head: 'a'.repeat(40), mode: 'auto', manual: true,
        steps: [{ id: oldPair, local: 'main.tex', cloud: 'main.tex', beforeLocal: 'local change\n',
          beforeRemote: 'remote change\n', target: 'unconfirmed text\n' }] },
    };
    const oldBytes = record(old), backupBytes = 'pre-existing backup must stay intact';
    await mkdir(join(storage, id, 'history'), { recursive: true });
    await writeFile(join(storage, id, 'binding.json'), oldBytes);
    await writeFile(join(storage, id, 'history', 'backup.json'), backupBytes);
    const vsix = unzipSync(await readFile(`dist/overleaf-file-sync-${version}.vsix`));
    const script = Buffer.from(vsix['extension/dist/extension.cjs']).toString();
    const commands = new Map();
    const uri = (o) => ({ ...o, toString: () => o.scheme + ':' + o.path });
    const vscode = {
      QuickPickItemKind: { Separator: -1 }, ThemeColor: class {},
      StatusBarAlignment: { Left: 1 }, OverviewRulerLane: { Right: 1 },
      ViewColumn: { Active: 1 }, ProgressLocation: { Notification: 1 }, EventEmitter: class { fire() {} dispose() {} },
      Uri: { from: uri, joinPath: (_, ...parts) => uri({ scheme: 'file', path: parts.join('/') }) },
      languages: { registerCodeLensProvider: disposable },
      env: { clipboard: { readText: async () => '', writeText: async () => {} } },
      window: {
        createStatusBarItem: () => ({ show: noop, hide: noop, dispose: noop }),
        createTextEditorDecorationType: disposable, registerWebviewViewProvider: disposable,
        visibleTextEditors: [], onDidChangeVisibleTextEditors: disposable,
        withProgress: async (_options, fn) => fn({ report: noop }),
        showInputBox: async () => id,
        showQuickPick: async (items) => {
          if (typeof items[0] === 'string') return items[0];
          const detail = items.find((item) => item.command === 'detail' && item.binding?.projectId === id);
          if (detail) return manageStep++ === 0 ? detail : undefined;
          const reset = items.find((item) => item.command === 'reset');
          if (reset) return manageStep++ === 1 ? reset : undefined;
          return items.find((item) => item.key === 'preview');
        },
        showWarningMessage: async (message, options, ...actions) => {
          warnings.push({ message, detail: options?.detail, actions });
          if (message === '解除绑定并重新开始？') return selected === 'reconnect' ? '解除并重新连接' : undefined;
          return actions[0];
        },
        showErrorMessage: async (error) => { errors.push(String(error)); },
        showInformationMessage: async (message) => { notices.push(String(message)); },
        createWebviewPanel: (type) => {
          assert.ok(['overleafSync.pairing', 'overleafSync.compare'].includes(type), type);
          let receive, onDispose, disposed = false;
          const entry = { type, data: undefined, send: (message) => receive(message) };
          const panel = { webview: { cspSource: 'test:', asWebviewUri: (value) => value,
            onDidReceiveMessage: (fn) => { receive = fn; return disposable(); },
            postMessage: async (message) => {
              if (message.kind === 'init') {
                entry.data = message.data;
                if (type === 'overleafSync.pairing') queueMicrotask(() => receive({
                  kind: 'save', pairs: message.data.pairs, excluded: message.data.excluded, types: message.data.types,
                }));
              }
              return true;
            },
            set html(_) { queueMicrotask(() => !disposed && receive({ kind: 'ready' })); },
          }, onDidDispose: (fn) => { onDispose = fn; },
          dispose: () => { if (!disposed) { disposed = true; entry.disposed = true; onDispose?.(); } } };
          panels.push(entry);
          return panel;
        },
      },
      workspace: { textDocuments: [], workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }], isTrusted: true,
        onDidChangeTextDocument: disposable, onDidCloseTextDocument: disposable },
      commands: { registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); },
        executeCommand: async (name) => assert.fail('Unexpected command ' + name) },
    };
    const mod = { exports: {} };
    compileFunction(script, ['require', 'module', 'exports'])((name) => {
      if (name === 'vscode') return vscode;
      if (name === 'node:child_process') return { ...childProcess, execFile: (command, args, options, callback) => {
        assert.equal(command, 'git');
        const redirected = args.map((arg) => {
          if (arg === 'credential.helper=osxkeychain') return 'credential.helper=';
          if (/^(?:https?:|ssh:|git:)/i.test(arg)) { assert.equal(arg, 'https://git@git.overleaf.com/' + id); return bare; }
          return arg;
        });
        assert.ok(!redirected.includes('credential.helper=osxkeychain'));
        return childProcess.execFile(command, redirected, { ...options, env: {
          ...isolatedGit(), LC_ALL: 'C', GIT_AUTHOR_NAME: 'Overleaf File Sync', GIT_COMMITTER_NAME: 'Overleaf File Sync',
          GIT_AUTHOR_EMAIL: 'sync@localhost', GIT_COMMITTER_EMAIL: 'sync@localhost',
        } }, callback);
      } };
      return require(name);
    }, mod, mod.exports);
    await mod.exports.activate({ subscriptions, extensionUri: uri({ scheme: 'file', path: '/extension' }),
      workspaceState: { get: (key) => workspaceState.get(key), update: async (key, value) => { workspaceState.set(key, value); } },
      secrets: { get: async () => undefined }, globalStorageUri: { fsPath: storage } });

    await commands.get('overleafSync.bindings')();
    assert.equal(await readFile(join(storage, id, 'binding.json'), 'utf8'), oldBytes, 'cancel preserves binding and pending');
    assert.equal(workspaceState.get('overleafSync.binding'), id);
    assert.match(warnings.at(-1).detail, /待核验/);
    assert.match(warnings.at(-1).detail, /main\.tex/);
    assert.match(warnings.at(-1).detail, /不(?:会)?重新发送/);
    assert.equal(remote(), 'remote change\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local change\n');

    selected = 'reconnect'; manageStep = 0;
    await commands.get('overleafSync.bindings')();
    const archive = await readdir(join(storage, id, 'released-bindings'));
    assert.equal(archive.length, 1);
    assert.equal(await readFile(join(storage, id, 'released-bindings', archive[0]), 'utf8'), oldBytes);
    assert.equal(await readFile(join(storage, id, 'history', 'backup.json'), 'utf8'), backupBytes);
    assert.equal(workspaceState.get('overleafSync.binding'), id, 'the confirmed action reconnects the original Git project');
    assert.equal(remote(), 'remote change\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local change\n');

    const binding = JSON.parse(JSON.parse(await readFile(join(storage, id, 'binding.json'), 'utf8')).data);
    assert.equal(binding.mode, 'preview');
    assert.equal(binding.pending, undefined);
    assert.equal(binding.pairs.length, 1);
    assert.notEqual(binding.pairs[0].id, oldPair);
    assert.equal(binding.pairs[0].base, undefined);
    assert.equal(remote(), 'remote change\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local change\n');
    assert.equal(await readFile(join(storage, id, 'history', 'backup.json'), 'utf8'), backupBytes);

    const review = commands.get('overleafSync.openReview')(binding.pairs[0].id);
    await until(() => panels.some((entry) => entry.type === 'overleafSync.compare' && entry.data), 'first review');
    const compare = panels.findLast((entry) => entry.type === 'overleafSync.compare');
    assert.match(compare.data.status, /首次/);
    assert.equal(compare.data.local, 'local change\n');
    assert.equal(compare.data.remote, 'remote change\n');
    compare.send({ kind: 'decide', decision: 'push' });
    await review;
    assert.equal(remote(), 'local change\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local change\n');
    assert.deepEqual(errors, []);
  } finally {
    for (const item of subscriptions.reverse()) item?.dispose?.();
    await rm(temp, { recursive: true, force: true });
  }
});

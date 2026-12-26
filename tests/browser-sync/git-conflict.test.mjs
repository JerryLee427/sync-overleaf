import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import * as childProcess from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { buildSync } = require('esbuild');
const fixtureEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:GIT_|VSCODE_GIT_|SSH_ASKPASS)/i.test(key))),
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/usr/bin/false',
  SSH_ASKPASS: '/usr/bin/false',
});
const noop = () => {};
const disposable = () => ({ dispose: noop });
const until = async (predicate, label) => {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('Timed out: ' + label);
};

test('Git conflict command confirms one side once, checks stale content and writes through real local Git', { timeout: 30000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-git-conflict-')));
  const bare = join(temp, 'remote.git'), collaborator = join(temp, 'collaborator');
  const root = join(temp, 'paper'), home = join(temp, 'storage');
  const id = 'abcdef012345abcdef012345', pairId = randomUUID();
  const git = (cwd, ...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, stdio: 'pipe', env: fixtureEnv() });
  const remote = () => git(temp, '--git-dir=' + bare, 'show', 'main:main.tex').toString();
  let subscriptions = [];
  try {
    git(temp, 'init', '--bare', '-q', '-b', 'main', bare);
    git(temp, 'clone', '-q', bare, collaborator);
    await mkdir(root);
    await writeFile(join(collaborator, 'main.tex'), 'remote first\n');
    git(collaborator, 'add', '--', 'main.tex');
    git(collaborator, 'commit', '-qm', 'initial');
    git(collaborator, 'push', '-q', 'origin', 'main');
    await writeFile(join(root, 'main.tex'), 'local first\n');

    const data = JSON.stringify({ version: 1, project: id, root,
      pairs: [{ id: pairId, local: 'main.tex', cloud: 'main.tex', base: 'common base\n' }],
      mode: 'preview', minutes: 1440, paused: false, needsAuth: true });
    await mkdir(join(home, id), { recursive: true });
    await writeFile(join(home, id, 'binding.json'), JSON.stringify({
      version: 1, data, hash: createHash('sha256').update(data).digest('hex'),
    }));

    const commands = new Map(), warnings = [], errors = [], panels = [];
    let approve = false;
    const uri = (o) => ({ ...o, toString: () => o.scheme + ':' + o.path });
    const vscode = {
      ThemeColor: class {}, StatusBarAlignment: { Left: 1 }, OverviewRulerLane: { Right: 1 },
      ViewColumn: { Active: 1 }, ProgressLocation: { Notification: 1 },
      EventEmitter: class { fire() {} dispose() {} },
      Uri: { from: uri, joinPath: (_, ...parts) => uri({ scheme: 'file', path: parts.join('/') }) },
      languages: { registerCodeLensProvider: disposable },
      env: { clipboard: { readText: async () => '', writeText: async () => {} } },
      window: {
        createStatusBarItem: () => ({ show: noop, hide: noop, dispose: noop }),
        createTextEditorDecorationType: disposable,
        registerWebviewViewProvider: disposable,
        visibleTextEditors: [], onDidChangeVisibleTextEditors: disposable,
        withProgress: async (_options, fn) => fn(),
        showWarningMessage: async (message, options, label) => {
          warnings.push({ message, detail: options.detail, label });
          return approve ? label : undefined;
        },
        showErrorMessage: async (error) => { errors.push(String(error)); },
        showInformationMessage: async () => undefined,
        createWebviewPanel: (type) => {
          assert.equal(type, 'overleafSync.compare');
          let receive, onDispose, disposed = false;
          const entry = { messages: [], data: undefined, send: (decision) => receive({ kind: 'decide', decision }) };
          const panel = {
            webview: {
              cspSource: 'test:', asWebviewUri: (value) => value,
              onDidReceiveMessage: (fn) => { receive = fn; return disposable(); },
              postMessage: async (message) => {
                entry.messages.push(message);
                if (message.kind === 'init') entry.data = message.data;
                return true;
              },
              set html(_) { queueMicrotask(() => !disposed && receive({ kind: 'ready' })); },
            },
            onDidDispose: (fn) => { onDispose = fn; },
            dispose: () => { if (!disposed) { disposed = true; entry.disposed = true; onDispose?.(); } },
          };
          panels.push(entry);
          return panel;
        },
      },
      workspace: {
        textDocuments: [], workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }], isTrusted: true,
        onDidChangeTextDocument: disposable, onDidCloseTextDocument: disposable,
      },
      commands: {
        registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); },
        executeCommand: async (name) => assert.fail('Unexpected command ' + name),
      },
    };
    const script = buildSync({ entryPoints: ['vscode/src/extension.ts'], bundle: true,
      platform: 'node', format: 'cjs', external: ['vscode'], write: false,
      define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify('https://latex.example.org') },
    }).outputFiles[0].text;
    const mod = { exports: {} };
    compileFunction(script, ['require', 'module', 'exports'])(
      (name) => {
        if (name === 'vscode') return vscode;
        if (name === 'node:child_process') return {
          ...childProcess,
          execFile: (command, args, options, callback) => {
            assert.equal(command, 'git');
            const expected = 'https://git@git.overleaf.com/' + id;
            const redirected = args.map((arg) => {
              if (arg === 'credential.helper=osxkeychain') return 'credential.helper=';
              if (/^(?:https?:|ssh:|git:)/i.test(arg)) {
                assert.equal(arg, expected, 'unexpected remote');
                return bare;
              }
              return arg;
            });
            assert.ok(!redirected.includes('credential.helper=osxkeychain'));
            return childProcess.execFile(command, redirected,
              { ...options, env: {
                ...fixtureEnv(), LC_ALL: 'C',
                GIT_AUTHOR_NAME: 'Overleaf File Sync', GIT_COMMITTER_NAME: 'Overleaf File Sync',
                GIT_AUTHOR_EMAIL: 'sync@localhost', GIT_COMMITTER_EMAIL: 'sync@localhost',
              } }, callback);
          },
        };
        return require(name);
      }, mod, mod.exports,
    );
    const workspaceState = new Map([['overleafSync.binding', id]]);
    await mod.exports.activate({ subscriptions, extensionUri: uri({ scheme: 'file', path: '/extension' }),
      workspaceState: { get: (key) => workspaceState.get(key), update: async (key, value) => { workspaceState.set(key, value); } }, secrets: { get: async () => undefined },
      globalStorageUri: { fsPath: home } });
    const open = async () => {
      const count = panels.length;
      const result = commands.get('overleafSync.openReview')(pairId);
      await until(() => panels.length > count && panels.at(-1).data, 'comparison panel');
      return { panel: panels.at(-1), result };
    };

    // Decline, then select the same direction on the same comparison page.
    let { panel, result } = await open();
    assert.equal(panel.data.local, 'local first\n');
    assert.equal(panel.data.remote, 'remote first\n');
    assert.match(panel.data.status, /冲突/);
    panel.send('push');
    await until(() => panel.messages.some((m) => m.kind === 'retry'), 'cancelled confirmation');
    assert.equal(remote(), 'remote first\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local first\n');
    assert.equal(warnings.length, 1);
    assert.equal(panel.disposed, undefined);
    approve = true;
    panel.send('push');
    await result;
    assert.equal(warnings.length, 2, 'one confirmation per click');
    assert.equal(remote(), 'local first\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local first\n');

    // Advance each side independently, then select the web version.
    git(collaborator, 'pull', '-q', '--ff-only', 'origin', 'main');
    await writeFile(join(collaborator, 'main.tex'), 'remote second\n');
    git(collaborator, 'add', '--', 'main.tex');
    git(collaborator, 'commit', '-qm', 'remote second');
    git(collaborator, 'push', '-q', 'origin', 'main');
    await writeFile(join(root, 'main.tex'), 'local second\n');
    ({ panel, result } = await open());
    assert.match(panel.data.status, /冲突/);
    panel.send('pull');
    await result;
    assert.equal(warnings.length, 3);
    assert.equal(remote(), 'remote second\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'remote second\n');

    // A local change made after opening the comparison invalidates its fingerprint.
    await writeFile(join(root, 'main.tex'), 'local third\n');
    ({ panel, result } = await open());
    await writeFile(join(root, 'main.tex'), 'local changed during review\n');
    panel.send('push');
    await until(() => panel.messages.some((m) => m.kind === 'retry' && /变化/.test(m.message)), 'stale review');
    assert.equal(warnings.length, 4);
    assert.equal(remote(), 'remote second\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local changed during review\n');
    panel.send('skip');
    await result;
    assert.deepEqual(errors, []);
  } finally {
    for (const sub of subscriptions.reverse()) sub?.dispose?.();
    await rm(temp, { recursive: true, force: true });
  }
});

import test, { beforeEach } from 'node:test';
import { assertConnectionTestPortsFree } from './port-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import * as childProcess from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { manualOfferAvailable, memoryTrust, waitForManualOffer } from './connect-fixture.mjs';

beforeEach(assertConnectionTestPortsFree);

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { unzipSync } = require('fflate');
const { buildSync } = require('esbuild');
const version = require('./package.json').version;
const cloud = 'https://www.overleaf.com';
const id = 'abcdef012345abcdef012345';
const doc = 'bcdef012345abcdef012345a';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const record = (value) => { const data = JSON.stringify(value); return JSON.stringify({ version: 1, data, hash: sha(data) }); };
const decode = (bytes) => JSON.parse(JSON.parse(bytes).data);
const noop = () => {};
const disposable = () => ({ dispose: noop });
const env = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|VSCODE_GIT_|SSH_ASKPASS)/i.test(key))),
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false',
});
async function until(predicate, label) {
  for (let i = 0; i < 500; i++) { if (await predicate()) return; await delay(20); }
  assert.fail('Timed out: ' + label);
}

async function setup() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-packaged-switch-')));
  const bare = join(temp, 'remote.git'), collaborator = join(temp, 'collaborator');
  const root = join(temp, 'paper'), storage = join(temp, 'storage');
  const git = (cwd, ...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, stdio: 'pipe', env: env() });
  git(temp, 'init', '--bare', '-q', '-b', 'main', bare);
  git(temp, 'clone', '-q', bare, collaborator);
  await mkdir(root);
  await writeFile(join(root, 'main.tex'), 'local version\n');
  await writeFile(join(collaborator, 'main.tex'), 'remote version\n');
  git(collaborator, 'add', '--', 'main.tex');
  git(collaborator, 'commit', '-qm', 'initial');
  git(collaborator, 'push', '-q', 'origin', 'main');
  const browserBase = join(storage, 'browser', sha(root.normalize('NFC').toLowerCase()));
  const browserDir = join(browserBase, 'project-' + sha(JSON.stringify([cloud, id])));
  const gitDir = join(storage, id);
  await mkdir(browserDir, { recursive: true });
  await mkdir(join(gitDir, 'history'), { recursive: true });
  const gitPair = randomUUID();
  const gitBinding = { version: 1, project: id, root, generation: randomUUID(),
    pairs: [{ id: gitPair, local: 'main.tex', cloud: 'main.tex', base: 'old common\n' }],
    mode: 'auto', minutes: 1440, paused: true, needsAuth: true, branch: 'main' };
  const browserBinding = { site: cloud, projectId: id, root, revision: randomUUID(), mode: 'auto',
    pairs: [{ local: 'main.tex', path: 'main.tex', documentId: doc }], excluded: [] };
  await writeFile(join(browserDir, 'files.json'), record(browserBinding));
  await writeFile(join(gitDir, 'binding.json'), record(gitBinding));
  await writeFile(join(gitDir, 'history', 'old-backup'), 'old backup');
  const browserPending = { id: randomUUID(), time: Date.now() - 30000, site: cloud, root, local: 'main.tex',
    raw: 'local version\n', page: { projectId: id, documentId: doc, path: 'main.tex', text: 'remote version\n' },
    direction: 'push', target: 'unconfirmed text\n' };
  const gitPending = { id: randomUUID(), time: Date.now() - 30000, head: 'a'.repeat(40), mode: 'auto', manual: true,
    steps: [{ id: gitPair, local: 'main.tex', cloud: 'main.tex', beforeLocal: 'local version\n',
      beforeRemote: 'remote version\n', target: 'unconfirmed text\n' }] };
  return { temp, root, storage, bare, browserBase, browserDir, gitDir, gitBinding, browserBinding, browserPending, gitPending,
    remote: () => git(temp, '--git-dir=' + bare, 'show', 'main:main.tex').toString() };
}

async function host(fixture, activeGit = false, options = {}) {
  const script = process.env.OVERLEAF_TEST_SOURCE
    ? buildSync({ entryPoints: ['vscode/src/extension.ts'], bundle: true, platform: 'node', target: 'node20',
      external: ['vscode'], write: false,
      define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify('https://latex.example.org') } }).outputFiles[0].text
    : Buffer.from(unzipSync(await readFile(`dist/overleaf-file-sync-${version}.vsix`))['extension/dist/extension.cjs']).toString();
  const commands = new Map(), subscriptions = [], warnings = [], errors = [], notices = [], invoked = [], comparisons = [];
  const workspaceState = new Map(activeGit ? [
    ['overleafSync.binding', id], ['overleafSync.bindingGeneration', fixture.gitBinding.generation],
  ] : []);
  for (const [key, value] of options.workspaceState ?? []) workspaceState.set(key, value);
  const pairings = [], secrets = memoryTrust();
  let answer = '取消', clipboard = '', sidebar, sidebarModel, allowPair = true, transferPanel, transferState, reviewPanel, fileDialog, decision, overwriteAllowed = true;
  const uri = (o) => ({ ...o, toString: () => o.scheme + ':' + o.path });
  const vscode = {
    QuickPickItemKind: { Separator: -1 }, ThemeColor: class {}, StatusBarAlignment: { Left: 1 },
    OverviewRulerLane: { Right: 1 }, ViewColumn: { Active: 1 }, ProgressLocation: { Notification: 1 },
    EventEmitter: class { fire() {} dispose() {} },
    Uri: { from: uri, joinPath: (_, ...parts) => uri({ scheme: 'file', path: parts.join('/') }),
      file: (path) => ({ scheme: 'file', fsPath: path, path }) },
    languages: { registerCodeLensProvider: disposable },
    env: { clipboard: { readText: async () => clipboard, writeText: async (value) => { clipboard = value; } } },
    window: {
      createStatusBarItem: () => ({ show: noop, hide: noop, dispose: noop }),
      createTextEditorDecorationType: disposable,
      registerWebviewViewProvider: (_, view) => { sidebar = view; return disposable(); },
      visibleTextEditors: [], onDidChangeVisibleTextEditors: disposable,
      withProgress: async (_options, fn) => fn({ report: noop }),
      showInputBox: async () => id,
      showOpenDialog: async () => fileDialog,
      showQuickPick: async (items) => typeof items[0] === 'string' ? items[0] : items.find((item) => item.key === 'preview'),
      showWarningMessage: async (message, options, ...actions) => {
        warnings.push({ message, detail: options?.detail, actions });
        if (message === '确认浏览器连接' && !allowPair) return undefined;
        if (/^确认覆盖 \d+ 个文件？$/.test(message)) return overwriteAllowed ? actions[0] : undefined;
        if (message === '更换同步文件夹并断开当前连接？') return answer === '取消' ? undefined : actions[0];
        if (message === '文件传输需要连接整个项目。') return answer === '取消' ? undefined : actions[0];
        return message === '上次同步结果仍待核验' ? (answer === '取消' ? undefined : answer) : actions[0];
      },
      showInformationMessage: async (message, _options, ...actions) => {
        notices.push(message);
        if (message === '确认浏览器连接' && !allowPair) return undefined;
        return actions[0];
      },
      showErrorMessage: async (error) => { errors.push(String(error)); },
      createWebviewPanel: (type) => {
        assert.ok(['overleafSync.pairing', 'overleafSync.compare', 'overleafSync.transfer', 'overleafSync.review'].includes(type), type);
        let receive, disposed = false;
        const disposeHandlers = [];
        const panel = { webview: { cspSource: 'test:', asWebviewUri: (value) => value,
          onDidReceiveMessage: (fn) => { receive = fn; return disposable(); },
          postMessage: async (message) => {
            if (type === 'overleafSync.transfer' && message.kind === 'state') transferState = message.state;
            if (type === 'overleafSync.review') { reviewPanel.messages.push(message); return true; }
            if (message.kind === 'init') {
              if (type === 'overleafSync.compare') {
                comparisons.push(message.data);
                queueMicrotask(() => receive({ kind: 'decide', decision: decision ?? (message.direct ? 'skip' : 'cancel') }));
              } else {
                pairings.push(message.data);
                queueMicrotask(() => receive({ kind: 'save',
                  pairs: message.data.pairs, excluded: message.data.excluded, types: message.data.types }));
              }
            }
            return true;
          },
          set html(_) { queueMicrotask(() => !disposed && receive({ kind: 'ready' })); },
        }, onDidDispose: (fn) => { disposeHandlers.push(fn); return disposable(); },
        dispose: () => { if (!disposed) { disposed = true; for (const fn of disposeHandlers) fn(); } } };
        if (type === 'overleafSync.transfer') {
          transferState = undefined;
          transferPanel = { panel, send: (message) => receive(message), state: () => transferState };
        }
        if (type === 'overleafSync.review') reviewPanel = { panel, messages: [], send: (message) => receive(message) };
        return panel;
      },
    },
    workspace: { textDocuments: [], workspaceFolders: [{ uri: { scheme: 'file', fsPath: fixture.root } }], isTrusted: true,
      onDidChangeTextDocument: disposable, onDidCloseTextDocument: disposable },
    commands: { registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); },
      executeCommand: async (name) => {
        assert.ok(['overleafSync.backups', 'overleafSync.files.focus'].includes(name), name);
        invoked.push(name);
        if (name === 'overleafSync.files.focus' && !sidebarModel) {
          let receive;
          sidebar.resolveWebviewView({
            webview: {
              cspSource: 'test:',
              asWebviewUri: (value) => value,
              onDidReceiveMessage: (fn) => { receive = fn; return disposable(); },
              postMessage: async (model) => { sidebarModel = model; return true; },
            },
            onDidDispose: disposable,
          });
          await receive({ kind: 'ready' });
        }
      } },
  };
  const mod = { exports: {} };
  compileFunction(script, ['require', 'module', 'exports'])((name) => {
    if (name === 'vscode') return vscode;
    if (name === 'node:child_process') return { ...childProcess, execFile: (command, args, options, callback) => {
      assert.equal(command, 'git');
      const redirected = args.map((arg) => {
        if (arg === 'credential.helper=osxkeychain') return 'credential.helper=';
        if (/^(?:https?:|ssh:|git:)/i.test(arg)) { assert.equal(arg, 'https://git@git.overleaf.com/' + id); return fixture.bare; }
        return arg;
      });
      return childProcess.execFile(command, redirected, { ...options, env: { ...env(), LC_ALL: 'C',
        GIT_AUTHOR_NAME: 'Overleaf File Sync', GIT_COMMITTER_NAME: 'Overleaf File Sync',
        GIT_AUTHOR_EMAIL: 'sync@localhost', GIT_COMMITTER_EMAIL: 'sync@localhost' } }, callback);
    } };
    return require(name);
  }, mod, mod.exports);
  await mod.exports.activate({ subscriptions, extensionUri: uri({ scheme: 'file', path: '/extension' }),
    workspaceState: { get: (key) => workspaceState.get(key), update: async (key, value) => { workspaceState.set(key, value); } },
    secrets, globalStorageUri: { fsPath: fixture.storage } });
  return { commands, warnings, errors, notices, invoked, comparisons, pairings, workspaceState, subscriptions, model: () => sidebar.browser,
    gitReady: () => /^上次检查 /.test(sidebar.detail || ''),
    sidebarModel: () => sidebarModel,
    answer: (value) => { answer = value; }, clipboard: () => clipboard,
    allowPair: (value) => { allowPair = value; },
    confirmOverwrite: (value) => { overwriteAllowed = value; },
    decide: (value) => { decision = value; },
    folder: () => sidebar.folder,
    reviewPanel: () => reviewPanel,
    choose: (paths) => { fileDialog = paths.map((path) => ({ scheme: 'file', fsPath: path })); },
    transfer: () => transferPanel,
    close: async () => {
      for (const item of subscriptions.reverse()) item?.dispose?.();
      await delay(50);
    },
  };
}

// This is an in-process peer for the packaged VSIX. It emulates an online
// project over loopback and records every request, without launching a browser.
async function peer({ failCatalog = false, scope = 'project', assets = false, nested = false, expectDecline = false } = {}) {
  const candidate = await waitForManualOffer();
  const seen = [], epoch = randomUUID();
  const assetFiles = new Map([
    ['figures/remote.pdf', { fileId: 'c'.repeat(24), bytes: Buffer.from([37, 80, 68, 70, 0, 255]) }],
  ]);
  const handles = new Map();
  const versionFor = (entry) => 'file:' + entry.fileId + ':' + sha(entry.bytes);
  const nestedDoc = 'd'.repeat(24);
  const files = [{ documentId: doc, path: 'main.tex' },
    ...(nested ? [{ documentId: nestedDoc, path: 'chapters/intro.tex' }] : [])];
  let alive = true, focused = files[0];
  const connected = candidate.connect({ site: cloud, projectId: id, scope }, async () => true, async (request) => {
    seen.push(request.kind);
    const file = request.file ?? focused;
    let result;
    if (request.kind === 'catalog' && failCatalog) result = { kind: 'paused', reason: '暂时无法读取项目' };
    else if (request.kind === 'catalog') result = { kind: 'tree', projectId: id, files, excluded: 0, canOpen: true };
    else if (request.kind === 'fetch') result = { kind: 'copy', file, text: 'remote version\n', issue: '', active: true };
    else if (request.kind === 'focus' || request.kind === 'begin' || request.kind === 'finish') {
      if (request.kind === 'focus') focused = file;
      result = { kind: 'ok' };
    }
    else if (request.kind === 'read') result = { kind: 'page', snapshot: { ...file, projectId: id,
      text: 'remote version\n', editorEpoch: epoch, generation: 1, blocked: '', server: 'match' } };
    else if (assets && request.kind === 'asset-list')
      result = { kind: 'asset-tree', projectId: id,
        files: [...assetFiles].map(([path, entry]) => ({ path, version: versionFor(entry), size: entry.bytes.length })),
        folders: ['figures'] };
    else if (assets && request.kind === 'asset-open') {
      const entry = assetFiles.get(request.path);
      if (!entry || versionFor(entry) !== request.version) result = { kind: 'asset-error', reason: '文件已变化' };
      else {
        const token = randomUUID();
        handles.set(token, { kind: 'read', bytes: entry.bytes });
        result = { kind: 'asset-opened', id: token, size: entry.bytes.length };
      }
    } else if (assets && request.kind === 'asset-read') {
      const handle = handles.get(request.id);
      assert.equal(handle.kind, 'read');
      const bytes = handle.bytes.subarray(request.offset, request.offset + 192 * 1024);
      result = { kind: 'asset-data', id: request.id, offset: request.offset,
        data: bytes.toString('base64'), done: request.offset + bytes.length === handle.bytes.length };
    } else if (assets && request.kind === 'asset-start') {
      const current = assetFiles.get(request.path);
      if ((current ? versionFor(current) : null) !== request.expected) result = { kind: 'asset-error', reason: '文件已变化' };
      else {
        const token = randomUUID();
        handles.set(token, { kind: 'write', path: request.path, size: request.size, chunks: [] });
        result = { kind: 'asset-started', id: token };
      }
    } else if (assets && request.kind === 'asset-chunk') {
      const handle = handles.get(request.id);
      assert.equal(handle.kind, 'write');
      assert.equal(request.offset, handle.chunks.reduce((size, chunk) => size + chunk.length, 0));
      handle.chunks.push(Buffer.from(request.data, 'base64'));
      result = { kind: 'ok' };
    } else if (assets && request.kind === 'asset-commit') {
      const handle = handles.get(request.id), uploaded = Buffer.concat(handle.chunks);
      assert.equal(uploaded.length, handle.size);
      assetFiles.set(handle.path, { fileId: 'd'.repeat(24), bytes: uploaded });
      result = { kind: 'ok' };
    } else if (assets && request.kind === 'asset-close') {
      handles.delete(request.id);
      result = { kind: 'ok' };
    }
    else result = { kind: 'stale' };
    return result;
  }, () => { alive = false; });
  if (expectDecline) await assert.rejects(connected, undefined, 'declining must reject the connection');
  else await connected;
  return { get alive() { return alive; }, close: () => candidate.close(), seen, assetFiles };
}

async function assertArchive(dir, expected) {
  const files = await readdir(join(dir, 'released-bindings'));
  const entries = await Promise.all(files.map((name) => readFile(join(dir, 'released-bindings', name), 'utf8')));
  assert.ok(entries.includes(expected), 'original uncertain record must remain archived');
}

async function waitGitCheck(app) {
  await until(() => app.gitReady() || app.errors.length, 'Git first check');
  assert.deepEqual(app.errors, []);
}

async function subfolderFixture() {
  const f = await setup();
  await rm(f.browserDir, { recursive: true });
  await rm(f.gitDir, { recursive: true });
  const manuscript = join(f.root, 'manuscript');
  await mkdir(join(manuscript, 'chapters'), { recursive: true });
  await mkdir(join(f.root, 'notes'));
  await writeFile(join(manuscript, 'main.tex'), 'manuscript local\n');
  await writeFile(join(manuscript, 'chapters', 'intro.tex'), 'manuscript chapter\n');
  await writeFile(join(f.root, 'notes', 'main.tex'), 'notes stay unchanged\n');
  const collaborator = join(f.temp, 'collaborator');
  await mkdir(join(collaborator, 'chapters'));
  await writeFile(join(collaborator, 'chapters', 'intro.tex'), 'remote chapter\n');
  const git = (...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: collaborator, stdio: 'pipe', env: env() });
  git('add', '--', 'chapters/intro.tex');
  git('commit', '-qm', 'add nested source');
  git('push', '-q', 'origin', 'main');
  return { ...f, manuscript };
}

function assertScopedPairing(pairing) {
  assert.deepEqual([...pairing.locals].sort(), ['chapters/intro.tex', 'main.tex']);
  assert.deepEqual(pairing.pairs.map((p) => [p.local, p.path]).sort(),
    [['chapters/intro.tex', 'chapters/intro.tex'], ['main.tex', 'main.tex']]);
  assert.ok(!pairing.locals.some((p) => p.includes('notes/') || p.startsWith('manuscript/')));
}

async function assertSurroundingFilesUnchanged(f) {
  assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
  assert.equal(await readFile(join(f.root, 'notes', 'main.tex'), 'utf8'), 'notes stay unchanged\n');
  assert.equal(await readFile(join(f.manuscript, 'chapters', 'intro.tex'), 'utf8'), 'manuscript chapter\n');
}

test('palette check refreshes active or paused Git differences without synchronizing', { timeout: 30000 }, async () => {
  const f = await setup();
  const bindingFile = join(f.gitDir, 'binding.json');
  const paper = join(f.root, 'main.tex');
  const commonText = f.remote();
  let app;
  try {
    app = await host(f);
    await app.commands.get('overleafSync.check')();
    assert.match([...app.errors, ...app.notices].join('\n'), /连接/);
    assert.equal(app.workspaceState.get('overleafSync.binding'), undefined);
    assert.equal(await manualOfferAvailable(), false);
    await app.close();

    // Let the regular startup sync establish a baseline while both copies
    // are equal. The normal interval is one day, so it cannot mask this check.
    await writeFile(paper, commonText);
    await writeFile(bindingFile, record({ ...f.gitBinding, paused: false, needsAuth: false }));
    app = await host(f, true);
    await waitGitCheck(app);
    const baseline = await readFile(bindingFile, 'utf8');
    assert.equal(decode(baseline).mode, 'auto');
    const changedLocal = commonText + 'local edit\n';
    await writeFile(paper, changedLocal);

    await app.commands.get('overleafSync.check')();
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.invoked, ['overleafSync.files.focus']);
    assert.match(app.sidebarModel().state, /有差异/);
    assert.match(app.sidebarModel().files[0].status, /待推送/);
    assert.equal(f.remote(), commonText);
    assert.equal(await readFile(paper, 'utf8'), changedLocal);
    assert.equal(await readFile(bindingFile, 'utf8'), baseline);
    await app.close();

    const paused = record({ ...decode(baseline), paused: true });
    await writeFile(bindingFile, paused);
    app = await host(f, true);
    await app.commands.get('overleafSync.check')();
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.invoked, ['overleafSync.files.focus']);
    assert.equal(app.sidebarModel().project.paused, true);
    assert.match(app.sidebarModel().files[0].status, /待推送/);
    assert.equal(f.remote(), commonText);
    assert.equal(await readFile(paper, 'utf8'), changedLocal);
    assert.equal(await readFile(bindingFile, 'utf8'), paused);
    assert.equal(app.workspaceState.get('overleafSync.binding'), id);
  } finally {
    await app?.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged Git sync uses selected workspace folder as the project root', { timeout: 30000 }, async () => {
  const f = await subfolderFixture(), app = await host(f);
  let reopened;
  try {
    app.choose([f.manuscript]);
    await app.commands.get('overleafSync.selectFolder')();
    assert.deepEqual(app.errors, []);
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'manuscript');
    assert.equal(app.folder()?.relative, 'manuscript');
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assertScopedPairing(app.pairings.at(-1));
    const saved = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(saved.root, f.manuscript);
    const main = saved.pairs.find((p) => p.local === 'main.tex');
    assert.ok(main);
    app.decide('pull');
    await app.commands.get('overleafSync.review')(main.id);
    assert.equal(await readFile(join(f.manuscript, 'main.tex'), 'utf8'), 'remote version\n');
    await assertSurroundingFilesUnchanged(f);
    assert.deepEqual(app.errors, []);
    const savedState = [...app.workspaceState];
    await app.close();
    reopened = await host(f, false, { workspaceState: savedState });
    assert.equal(reopened.folder()?.relative, 'manuscript', 'reopening retains the chosen sync root');
    await waitGitCheck(reopened);
    assert.equal(reopened.workspaceState.get('overleafSync.binding'), id);
    assert.deepEqual(reopened.pairings, [], 'normal reopen must reuse the saved Git pairing');
    assert.deepEqual(reopened.warnings, [], 'normal reopen must not ask to reconnect');
    const checked = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.ok(checked.checked > saved.checked, 'reopening must complete a fresh automatic Git check');
    assert.equal(checked.root, f.manuscript);
    assert.equal(checked.mode, saved.mode);
  } finally {
    if (reopened) await reopened.close();
    else await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('cancelling a folder change preserves the old workspace binding and its files', { timeout: 30000 }, async () => {
  const f = await setup();
  const manuscript = join(f.root, 'manuscript');
  await mkdir(manuscript);
  await writeFile(join(manuscript, 'main.tex'), 'new folder\n');
  const original = await readFile(join(f.gitDir, 'binding.json'), 'utf8');
  const app = await host(f, true);
  try {
    assert.equal(app.folder()?.relative, '', 'old workspace defaults to its root');
    app.choose([manuscript]);
    app.answer('取消');
    await app.commands.get('overleafSync.selectFolder')();
    assert.match(app.warnings.at(-1).message, /更换同步文件夹/);
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), undefined);
    assert.equal(app.workspaceState.get('overleafSync.binding'), id);
    assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), original);
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'new folder\n');
    assert.deepEqual(app.errors, []);
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('confirmed Git folder change stops the old session and reconnects with fresh scoped pairs', { timeout: 30000 }, async () => {
  const f = await setup();
  const manuscript = join(f.root, 'manuscript');
  await mkdir(manuscript);
  await writeFile(join(manuscript, 'main.tex'), 'new folder\n');
  const app = await host(f, true);
  try {
    app.choose([manuscript]);
    app.answer('断开并切换');
    await app.commands.get('overleafSync.selectFolder')();
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'manuscript');
    assert.equal(app.workspaceState.get('overleafSync.binding'), undefined);
    const paused = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(paused.root, f.root);
    assert.equal(paused.paused, true);
    assert.equal(paused.pairs[0].local, 'main.tex');
    assert.equal(await readFile(join(f.gitDir, 'history', 'old-backup'), 'utf8'), 'old backup');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assert.deepEqual(app.pairings.at(-1).locals, ['main.tex']);
    const rebound = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(rebound.root, manuscript);
    assert.equal(rebound.mode, 'preview', 'reconnecting after a folder change only checks initially');
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'new folder\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(f.remote(), 'remote version\n');
    app.decide('pull');
    await app.commands.get('overleafSync.review')(rebound.pairs[0].id);
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.deepEqual(app.errors, []);
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('missing stored sync folder never silently falls back to the workspace root', { timeout: 30000 }, async () => {
  const f = await setup(), app = await host(f, false, {
    workspaceState: [['overleafSync.syncFolder', 'manuscript']],
  });
  try {
    assert.equal(app.folder()?.relative, 'manuscript');
    assert.equal(app.folder()?.invalid, true);
    await app.commands.get('overleafSync.browserProject')();
    assert.equal(app.clipboard(), '');
    assert.equal(await manualOfferAvailable(), false);
    assert.match(app.errors.at(-1), /同步文件夹不可用/);
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(f.remote(), 'remote version\n');
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a missing sync folder can recover when its saved Git session has moved elsewhere', { timeout: 30000 }, async () => {
  const f = await setup(), chosen = join(f.root, 'replacement'), moved = join(f.temp, 'other-window');
  await mkdir(chosen);
  await mkdir(moved);
  await writeFile(join(chosen, 'main.tex'), 'replacement text\n');
  await writeFile(join(moved, 'main.tex'), 'other window text\n');
  const movedRecord = record({ ...f.gitBinding, root: moved, generation: randomUUID() });
  await writeFile(join(f.gitDir, 'binding.json'), movedRecord);
  const app = await host(f, true, { workspaceState: [['overleafSync.syncFolder', 'missing-manuscript']] });
  try {
    assert.equal(app.folder()?.invalid, true);
    assert.equal(app.workspaceState.get('overleafSync.binding'), id);
    app.choose([]);
    await app.commands.get('overleafSync.selectFolder')();
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'missing-manuscript');
    assert.equal(app.workspaceState.get('overleafSync.binding'), id);
    assert.equal(app.workspaceState.get('overleafSync.bindingGeneration'), f.gitBinding.generation);
    assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), movedRecord);
    assert.equal(app.folder()?.invalid, true);
    app.choose([chosen]);
    app.answer('断开并切换');
    await app.commands.get('overleafSync.selectFolder')();
    assert.deepEqual(app.errors, []);
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'replacement');
    assert.equal(app.workspaceState.get('overleafSync.binding'), undefined);
    assert.equal(app.workspaceState.get('overleafSync.bindingGeneration'), undefined);
    assert.equal(app.folder()?.relative, 'replacement');
    assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), movedRecord);
    assert.equal(await readFile(join(f.gitDir, 'history', 'old-backup'), 'utf8'), 'old backup');
    assert.equal(await readFile(join(chosen, 'main.tex'), 'utf8'), 'replacement text\n');
    assert.equal(await readFile(join(moved, 'main.tex'), 'utf8'), 'other window text\n');
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

for (const variant of ['removed binding', 'newer generation at the same root']) {
  test('a missing sync folder can recover from ' + variant, { timeout: 30000 }, async () => {
    const f = await setup(), chosen = join(f.root, 'replacement'), previous = join(f.root, 'missing-manuscript');
    await mkdir(chosen);
    await writeFile(join(chosen, 'main.tex'), 'replacement text\n');
    const bindingFile = join(f.gitDir, 'binding.json');
    const otherRecord = variant === 'removed binding' ? undefined
      : record({ ...f.gitBinding, root: previous, generation: randomUUID() });
    if (otherRecord === undefined) await rm(bindingFile);
    else await writeFile(bindingFile, otherRecord);
    const app = await host(f, true, { workspaceState: [['overleafSync.syncFolder', 'missing-manuscript']] });
    try {
      assert.equal(app.folder()?.invalid, true);
      app.choose([]);
      await app.commands.get('overleafSync.selectFolder')();
      assert.equal(app.workspaceState.get('overleafSync.binding'), id);
      assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'missing-manuscript');
      app.choose([chosen]);
      await app.commands.get('overleafSync.selectFolder')();
      assert.deepEqual(app.errors, []);
      assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'replacement');
      assert.equal(app.workspaceState.get('overleafSync.binding'), undefined);
      assert.equal(app.workspaceState.get('overleafSync.bindingGeneration'), undefined);
      assert.equal(app.folder()?.relative, 'replacement');
      if (otherRecord === undefined) await assert.rejects(readFile(bindingFile), { code: 'ENOENT' });
      else assert.equal(await readFile(bindingFile, 'utf8'), otherRecord);
      assert.equal(await readFile(join(f.gitDir, 'history', 'old-backup'), 'utf8'), 'old backup');
      assert.equal(await readFile(join(chosen, 'main.tex'), 'utf8'), 'replacement text\n');
      assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    } finally {
      await app.close();
      await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}

test('a missing folder with an uncertain browser write cannot be switched without a decision', { timeout: 30000 }, async () => {
  const f = await setup(), missing = join(f.root, 'manuscript');
  const oldBase = join(f.storage, 'browser', sha(missing.normalize('NFC').toLowerCase()));
  const oldProject = join(oldBase, 'project-' + sha(JSON.stringify([cloud, id])));
  await mkdir(oldProject, { recursive: true });
  await writeFile(join(oldProject, 'files.json'), record({ ...f.browserBinding, root: missing }));
  const pending = record({ ...f.browserPending, root: missing });
  await writeFile(join(oldBase, 'pending.json'), pending);
  const app = await host(f, false, { workspaceState: [['overleafSync.syncFolder', 'manuscript']] });
  try {
    assert.equal(app.folder()?.invalid, true);
    app.answer('取消');
    app.choose([f.root]);
    await app.commands.get('overleafSync.selectFolder')();
    assert.match(app.warnings.at(-1).message, /待核验/);
    assert.equal(await readFile(join(oldBase, 'pending.json'), 'utf8'), pending);
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'manuscript');
    assert.equal(app.folder()?.invalid, true);
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(f.remote(), 'remote version\n');
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('confirmed browser folder change disconnects the old session and reconnects without writing either folder', { timeout: 30000 }, async () => {
  const f = await setup(), manuscript = join(f.root, 'manuscript');
  await mkdir(manuscript);
  await writeFile(join(manuscript, 'main.tex'), 'new folder\n');
  const app = await host(f);
  let original, next;
  try {
    await app.commands.get('overleafSync.browserProject')();
    original = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'original browser check');
    assert.deepEqual(app.errors, []);
    app.answer('断开并切换');
    app.choose([manuscript]);
    await app.commands.get('overleafSync.selectFolder')();
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'manuscript');
    assert.equal(app.folder()?.relative, 'manuscript');
    await until(() => !original.alive, 'old browser session closed');
    assert.ok(!original.seen.includes('apply'));
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'new folder\n');
    await app.commands.get('overleafSync.browserProject')();
    next = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'new browser check');
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.pairings.at(-1).locals, ['main.tex']);
    assert.ok(!next.seen.includes('apply'));
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'new folder\n');
    app.decide('pull');
    await app.commands.get('overleafSync.browserReview')('main.tex');
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
  } finally {
    original?.close();
    next?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('an old browser merge draft cannot write after changing the sync folder', { timeout: 30000 }, async () => {
  const f = await setup(), manuscript = join(f.root, 'manuscript');
  await mkdir(manuscript);
  await writeFile(join(manuscript, 'main.tex'), 'new folder\n');
  const app = await host(f);
  let connection;
  try {
    await app.commands.get('overleafSync.browserProject')();
    connection = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'initial browser check');
    assert.deepEqual(app.errors, []);
    app.decide('merge');
    await app.commands.get('overleafSync.browserReview')('main.tex');
    await until(() => !!app.reviewPanel()?.messages.find((m) => m.kind === 'init'), 'review opened');
    const review = app.reviewPanel();
    const blocks = review.messages.find((m) => m.kind === 'init').blocks
      .map((b) => ({ ...b, value: b.remote, open: false, origin: 'remote' }));
    app.answer('断开并切换');
    app.choose([manuscript]);
    await app.commands.get('overleafSync.selectFolder')();
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'manuscript');
    review.send({ kind: 'apply', blocks });
    await until(() => review.messages.some((m) => m.kind === 'error'), 'stale review rejected');
    assert.ok(!connection.seen.includes('apply'), 'the old project must receive no write');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(await readFile(join(manuscript, 'main.tex'), 'utf8'), 'new folder\n');
  } finally {
    app.reviewPanel()?.panel.dispose();
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged browser sync uses selected workspace folder as the project root', { timeout: 30000 }, async () => {
  const f = await subfolderFixture(), app = await host(f);
  let connection;
  try {
    app.choose([f.manuscript]);
    await app.commands.get('overleafSync.selectFolder')();
    assert.deepEqual(app.errors, []);
    assert.equal(app.workspaceState.get('overleafSync.syncFolder'), 'manuscript');
    assert.equal(app.folder()?.relative, 'manuscript');
    await app.commands.get('overleafSync.browserProject')();
    connection = await peer({ nested: true });
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'browser folder check');
    assert.deepEqual(app.errors, []);
    assertScopedPairing(app.pairings.at(-1));
    app.decide('pull');
    await app.commands.get('overleafSync.browserReview')('main.tex');
    assert.equal(await readFile(join(f.manuscript, 'main.tex'), 'utf8'), 'remote version\n');
    await assertSurroundingFilesUnchanged(f);
    assert.deepEqual(app.errors, []);
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged Git to browser switch preserves the uncertain record and checks an existing browser pairing', { timeout: 30000 }, async () => {
  const f = await setup();
  const pendingBinding = { ...f.gitBinding, pending: f.gitPending };
  const original = record(pendingBinding);
  await writeFile(join(f.gitDir, 'binding.json'), original);
  const app = await host(f, true);
  let connection;
  try {
    await app.commands.get('overleafSync.check')();
    assert.match(app.errors.pop(), /待核对|待核验/);
    assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), original);
    assert.equal(f.remote(), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    app.invoked.length = 0;

    for (const answer of ['取消', '返回原连接核验']) {
      app.answer(answer);
      await app.commands.get('overleafSync.browserProject')();
      assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), original);
      assert.equal(app.workspaceState.get('overleafSync.binding'), id);
      assert.equal(app.clipboard(), '');
      assert.equal(await manualOfferAvailable(), false);
    }
    assert.deepEqual(app.invoked, ['overleafSync.backups'], 'return to the active Git project opens backup management');
    assert.match(app.warnings.at(-1).detail, /main\.tex/);
    assert.match(app.warnings.at(-1).detail, /结果未知/);
    app.answer('归档未决记录并切换连接方式');
    app.allowPair(false);
    await app.commands.get('overleafSync.browserProject')();
    await assertArchive(f.gitDir, original);
    const savedGit = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(savedGit.pending, undefined);
    assert.equal(savedGit.paused, true);
    assert.equal(savedGit.pairs[0].local, 'main.tex');
    assert.equal(savedGit.pairs[0].id, f.gitBinding.pairs[0].id, 'the existing Git pairing ID remains usable');
    assert.equal(await readFile(join(f.gitDir, 'history', 'old-backup'), 'utf8'), 'old backup');
    const declined = await peer({ expectDecline: true });
    assert.deepEqual(declined.seen, [], 'cancelling the Chrome connection does not send project requests');
    assert.equal(await manualOfferAvailable(), false);
    assert.equal(app.clipboard(), '', 'cancelling the following connection keeps the completed archive');
    assert.equal(decode(await readFile(join(f.browserDir, 'files.json'), 'utf8')).mode, 'auto');
    app.allowPair(true);
    await app.commands.get('overleafSync.browserProject')();
    connection = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'browser first check');
    assert.deepEqual(app.errors, []);
    const savedBrowser = decode(await readFile(join(f.browserDir, 'files.json'), 'utf8'));
    assert.equal(savedBrowser.mode, 'preview');
    assert.equal(savedBrowser.pairs[0].local, 'main.tex');
    assert.equal(savedBrowser.pairs[0].documentId, doc);
    assert.ok(connection.seen.includes('fetch'));
    assert.ok(!connection.seen.includes('apply'), 'switch must never replay an old write');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(f.remote(), 'remote version\n');
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged disconnected browser to Git switch offers review, cancel and safe archive', { timeout: 30000 }, async () => {
  const f = await setup();
  const pending = record(f.browserPending);
  await writeFile(join(f.browserBase, 'pending.json'), pending);
  const browserBefore = decode(await readFile(join(f.browserDir, 'files.json'), 'utf8'));
  const gitBefore = await readFile(join(f.gitDir, 'binding.json'), 'utf8');
  const app = await host(f);
  try {
    for (const answer of ['取消', '返回原连接核验']) {
      app.answer(answer);
      await app.commands.get('overleafSync.connect')();
      assert.equal(await readFile(join(f.browserBase, 'pending.json'), 'utf8'), pending);
      assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), gitBefore);
      assert.deepEqual(decode(await readFile(join(f.browserDir, 'files.json'), 'utf8')), browserBefore);
    }
    assert.match(app.warnings.at(-1).detail, /main\.tex/);
    app.answer('归档未决记录并切换连接方式');
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assert.deepEqual(app.errors, []);
    await assertArchive(f.browserBase, pending);
    await assert.rejects(readFile(join(f.browserBase, 'pending.json')), { code: 'ENOENT' });
    const browserAfter = decode(await readFile(join(f.browserDir, 'files.json'), 'utf8'));
    assert.equal(browserAfter.pairs[0].documentId, doc);
    const gitAfter = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(gitAfter.mode, 'preview');
    assert.equal(gitAfter.pairs[0].local, 'main.tex');
    assert.equal(gitAfter.pairs[0].id, f.gitBinding.pairs[0].id);
    assert.equal(gitAfter.pairs[0].base, undefined);
    assert.equal(await readFile(join(f.gitDir, 'history', 'old-backup'), 'utf8'), 'old backup');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(f.remote(), 'remote version\n');
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged active browser can switch to Git without sending the uncertain write again', { timeout: 30000 }, async () => {
  const f = await setup();
  const app = await host(f);
  let connection;
  try {
    await app.commands.get('overleafSync.browserProject')();
    connection = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'original browser first check');
    assert.deepEqual(app.errors, []);
    const pending = record(f.browserPending);
    await writeFile(join(f.browserBase, 'pending.json'), pending);
    const gitBefore = await readFile(join(f.gitDir, 'binding.json'), 'utf8');
    for (const answer of ['取消', '返回原连接核验']) {
      app.answer(answer);
      await app.commands.get('overleafSync.connect')();
      assert.equal(await readFile(join(f.browserBase, 'pending.json'), 'utf8'), pending);
      assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), gitBefore);
      assert.equal(connection.alive, true, 'declining keeps the original browser session');
    }
    assert.equal(app.comparisons.length, 1, 'return to an active browser opens its pending-file comparison');
    assert.equal(app.comparisons[0].local, 'local version\n');
    assert.equal(app.comparisons[0].remote, 'remote version\n');
    app.answer('归档未决记录并切换连接方式');
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assert.deepEqual(app.errors, []);
    await assertArchive(f.browserBase, pending);
    await assert.rejects(readFile(join(f.browserBase, 'pending.json')), { code: 'ENOENT' });
    const browserAfter = decode(await readFile(join(f.browserDir, 'files.json'), 'utf8'));
    assert.equal(browserAfter.pairs[0].documentId, doc);
    const gitAfter = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(gitAfter.mode, 'preview');
    assert.equal(gitAfter.pairs[0].id, f.gitBinding.pairs[0].id);
    assert.equal(gitAfter.pairs[0].base, undefined);
    assert.ok(!connection.seen.includes('apply'));
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
    assert.equal(f.remote(), 'remote version\n');
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged disconnected Git with a pending operation prompts before opening the browser', { timeout: 30000 }, async () => {
  const f = await setup();
  const original = record({ ...f.gitBinding, pending: f.gitPending });
  await writeFile(join(f.gitDir, 'binding.json'), original);
  const app = await host(f);
  let connection;
  try {
    app.answer('取消');
    await app.commands.get('overleafSync.browserProject')();
    assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), original);
    assert.equal(app.clipboard(), '');
    assert.equal(await manualOfferAvailable(), false);
    app.answer('归档未决记录并切换连接方式');
    await app.commands.get('overleafSync.browserProject')();
    assert.deepEqual(app.errors, []);
    await assertArchive(f.gitDir, original);
    connection = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'browser check after detached Git');
    assert.deepEqual(app.errors, []);
    assert.equal(decode(await readFile(join(f.browserDir, 'files.json'), 'utf8')).mode, 'preview');
    assert.ok(!connection.seen.includes('apply'));
    assert.equal(f.remote(), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged switch works in both directions without a pending operation', { timeout: 30000 }, async () => {
  const f = await setup();
  const app = await host(f, true);
  let connection;
  try {
    await app.commands.get('overleafSync.browserProject')();
    assert.match(app.warnings.at(-1).message, /已连接 Overleaf Git/);
    connection = await peer();
    await until(() => /已检查/.test(app.model()?.state || '') || app.errors.length, 'browser check after clean switch');
    assert.deepEqual(app.errors, []);
    assert.equal(decode(await readFile(join(f.browserDir, 'files.json'), 'utf8')).mode, 'preview');
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assert.match(app.warnings.at(-1).message, /切换到 Overleaf Git/);
    assert.deepEqual(app.errors, []);
    const gitAfter = decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8'));
    assert.equal(gitAfter.mode, 'preview');
    assert.equal(gitAfter.pairs[0].id, f.gitBinding.pairs[0].id);
    assert.ok(!connection.seen.includes('apply'));
    assert.equal(f.remote(), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged browser with an unreadable project can switch using its local pending record', { timeout: 30000 }, async () => {
  const f = await setup();
  const pending = record(f.browserPending);
  await writeFile(join(f.browserBase, 'pending.json'), pending);
  const app = await host(f);
  let connection;
  try {
    await app.commands.get('overleafSync.browserProject')();
    connection = await peer({ failCatalog: true });
    await until(() => app.model()?.state === '需重新检查', 'failed project identification');
    assert.equal(app.model().connected, true);
    app.errors.length = 0;
    app.answer('取消');
    await app.commands.get('overleafSync.connect')();
    assert.match(app.warnings.at(-1).detail, /网页项目身份尚未识别/);
    assert.match(app.warnings.at(-1).detail, /来自本目录的待核验记录/);
    assert.equal(await readFile(join(f.browserBase, 'pending.json'), 'utf8'), pending);
    assert.equal(connection.alive, true);
    app.answer('归档未决记录并切换连接方式');
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assert.deepEqual(app.errors, []);
    await assertArchive(f.browserBase, pending);
    assert.equal(decode(await readFile(join(f.browserDir, 'files.json'), 'utf8')).pairs[0].documentId, doc);
    assert.equal(decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8')).mode, 'preview');
    assert.ok(!connection.seen.includes('apply'));
    assert.equal(f.remote(), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged switch does not archive a different project pending in the same directory', { timeout: 30000 }, async () => {
  const f = await setup();
  const gitPending = record({ ...f.gitBinding, pending: f.gitPending });
  const otherPending = record({ ...f.browserPending,
    page: { ...f.browserPending.page, projectId: '1234567890abcdef12345678' } });
  await writeFile(join(f.gitDir, 'binding.json'), gitPending);
  await writeFile(join(f.browserBase, 'pending.json'), otherPending);
  const app = await host(f, true);
  try {
    app.answer('归档未决记录并切换连接方式');
    await app.commands.get('overleafSync.browserProject')();
    assert.match(app.errors.at(-1), /其他待核验|待核验记录已变化/);
    assert.equal(await readFile(join(f.gitDir, 'binding.json'), 'utf8'), gitPending);
    assert.equal(await readFile(join(f.browserBase, 'pending.json'), 'utf8'), otherPending);
    assert.equal(app.clipboard(), '');
    assert.equal(await manualOfferAvailable(), false);
    assert.equal(f.remote(), 'remote version\n');
    assert.equal(await readFile(join(f.root, 'main.tex'), 'utf8'), 'local version\n');
  } finally {
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged Git connection with zero text pairs opens transfer and protects another project', { timeout: 30000 }, async () => {
  const f = await setup(), outside = join(f.temp, 'outside'), otherId = 'f'.repeat(24);
  await rm(f.browserDir, { recursive: true });
  await rm(f.gitDir, { recursive: true });
  await rm(join(f.root, 'main.tex'));
  await mkdir(outside);
  const picture = join(outside, 'sample.png');
  await writeFile(picture, Buffer.from([0, 1, 255, 10]));
  await writeFile(join(outside, 'main.tex'), 'different project');
  const author = join(f.temp, 'collaborator'), pdf = Buffer.from([37, 80, 68, 70, 0, 255]);
  await writeFile(join(author, 'report.pdf'), pdf);
  await writeFile(join(author, 'fresh.pdf'), Buffer.from('new pdf'));
  const git = (...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd: author, stdio: 'pipe', env: env() });
  git('add', '--', 'report.pdf', 'fresh.pdf');
  git('commit', '-qm', 'sample pdf');
  git('push', '-q', 'origin', 'main');
  const otherBinding = { version: 1, project: otherId, root: outside, generation: randomUUID(),
    pairs: [{ id: randomUUID(), local: 'main.tex', cloud: 'main.tex' }], mode: 'preview',
    minutes: 5, paused: true };
  await mkdir(join(f.storage, otherId), { recursive: true });
  await writeFile(join(f.storage, otherId, 'binding.json'), record(otherBinding));
  const app = await host(f);
  try {
    await app.commands.get('overleafSync.connect')();
    await waitGitCheck(app);
    assert.deepEqual(decode(await readFile(join(f.gitDir, 'binding.json'), 'utf8')).pairs, []);
    assert.deepEqual(app.errors, []);
    const open = app.commands.get('overleafSync.transfer')();
    await until(() => app.transfer()?.state()?.busy === false, 'transfer panel ready');
    const view = app.transfer();
    view.send({ kind: 'direction', value: 'download' });
    await until(() => view.state().direction === 'download' && !view.state().busy, 'download direction');
    view.send({ kind: 'remoteFiles', paths: ['main.tex'] });
    await until(() => view.state().sourceLabel && !view.state().busy, 'remote selection');
    app.choose([outside]);
    view.send({ kind: 'chooseTarget' });
    await until(() => view.state().localTarget === outside && !view.state().busy, 'outside destination');
    view.send({ kind: 'prepare' });
    await until(() => !!view.state().plan && !view.state().busy, 'download plan');
    assert.equal(view.state().plan.items[0].status, 'protected');
    assert.equal(await readFile(join(outside, 'main.tex'), 'utf8'), 'different project');
    const downloads = join(f.temp, 'new-download-folder');
    await mkdir(downloads);
    view.send({ kind: 'remoteFiles', paths: ['report.pdf'] });
    await until(() => !view.state().plan && !view.state().busy, 'new download selection');
    app.choose([downloads]);
    view.send({ kind: 'chooseTarget' });
    await until(() => view.state().localTarget === downloads && !view.state().busy, 'new download folder');
    view.send({ kind: 'prepare' });
    await until(() => !!view.state().plan && !view.state().busy, 'pdf download plan');
    assert.equal(view.state().plan.items[0].target, join(downloads, 'report.pdf'));
    view.send({ kind: 'execute' });
    await until(() => view.state().plan?.items[0]?.status === 'success' && !view.state().busy, 'pdf downloaded');
    assert.deepEqual(await readFile(join(downloads, 'report.pdf')), pdf);
    await writeFile(join(downloads, 'main.tex'), 'older local version\n');
    await writeFile(join(downloads, 'report.pdf'), 'older pdf');
    view.send({ kind: 'remoteFiles', paths: ['report.pdf', 'main.tex', 'fresh.pdf'] });
    await until(() => !view.state().plan && !view.state().busy, 'multiple download selection');
    view.send({ kind: 'prepare' });
    await until(() => view.state().plan?.items.length === 3 && !view.state().busy, 'multiple download plan');
    const item = (name) => view.state().plan.items.find((entry) => entry.source === name);
    assert.equal(item('report.pdf').conflict, 'existing');
    assert.equal(item('main.tex').conflict, 'existing');
    assert.equal(item('fresh.pdf').status, 'pending');
    view.send({ kind: 'batchDuplicates', action: 'skip' });
    await until(() => item('report.pdf').status === 'skipped' && item('main.tex').status === 'skipped' && !view.state().busy, 'skip duplicates');
    assert.equal(item('fresh.pdf').status, 'pending');
    assert.equal(await readFile(join(downloads, 'report.pdf'), 'utf8'), 'older pdf');
    view.send({ kind: 'prepare' });
    await until(() => item('report.pdf')?.status === 'conflict' && !view.state().busy, 'rebuild download plan');
    view.send({ kind: 'batchDuplicates', action: 'replace' });
    await until(() => item('report.pdf').action === 'replace' && item('main.tex').action === 'replace' && !view.state().busy, 'replace duplicates');
    assert.equal(item('fresh.pdf').action, 'transfer');
    app.confirmOverwrite(false);
    view.send({ kind: 'execute' });
    await until(() => /已取消传输/.test(view.state().notice) && !view.state().busy, 'cancel overwrite');
    assert.match(app.warnings.at(-1).message, /确认覆盖 2 个文件/);
    assert.equal(await readFile(join(downloads, 'report.pdf'), 'utf8'), 'older pdf');
    await assert.rejects(readFile(join(downloads, 'fresh.pdf')));
    app.confirmOverwrite(true);
    view.send({ kind: 'execute' });
    await until(() => view.state().plan?.items.every((entry) => entry.status === 'success') && !view.state().busy, 'confirmed downloads');
    assert.deepEqual(await readFile(join(downloads, 'report.pdf')), pdf);
    assert.equal(await readFile(join(downloads, 'main.tex'), 'utf8'), 'remote version\n');
    assert.equal(await readFile(join(downloads, 'fresh.pdf'), 'utf8'), 'new pdf');
    view.send({ kind: 'direction', value: 'upload' });
    await until(() => view.state().direction === 'upload' && !view.state().busy, 'upload direction');
    app.choose([picture]);
    view.send({ kind: 'chooseFiles' });
    await until(() => view.state().sourceLabel && !view.state().busy, 'external file selected');
    view.send({ kind: 'prepare' });
    await until(() => !!view.state().plan && !view.state().busy, 'upload plan');
    assert.equal(view.state().plan.items[0].target, 'sample.png');
    view.panel.dispose();
    await open;
    assert.throws(() => childProcess.execFileSync('git', ['--git-dir=' + f.bare, 'show', 'main:sample.png'], { stdio: 'pipe' }));
    const second = app.commands.get('overleafSync.transfer')();
    await until(() => app.transfer() !== view && app.transfer()?.state()?.busy === false, 'new transfer panel');
    const next = app.transfer();
    app.choose([picture]);
    next.send({ kind: 'chooseFiles' });
    await until(() => next.state().sourceLabel && !next.state().busy, 'select again');
    next.send({ kind: 'prepare' });
    await until(() => !!next.state().plan && !next.state().busy, 'plan again');
    next.send({ kind: 'execute' });
    await until(() => next.state().plan?.items[0]?.status === 'success' && !next.state().busy, 'uploaded');
    assert.deepEqual(childProcess.execFileSync('git', ['--git-dir=' + f.bare, 'show', 'main:sample.png']), Buffer.from([0, 1, 255, 10]));
    assert.equal(f.remote(), 'remote version\n');
    next.panel.dispose();
    await second;
  } finally {
    app.transfer()?.panel.dispose();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged single-file session does not read the project when transfer switch is cancelled', { timeout: 30000 }, async () => {
  const f = await setup(), app = await host(f);
  let connection;
  try {
    await app.commands.get('overleafSync.browserConnect')();
    connection = await peer({ scope: 'single' });
    await until(() => app.model()?.connected && !!app.model()?.file, 'single file connected');
    await until(() => app.comparisons.length > 0 || app.errors.length > 0, 'single file checked');
    await until(() => app.model()?.connected && !app.model()?.busy, 'single file check finished');
    assert.deepEqual(app.errors, []);
    const before = [...connection.seen];
    app.answer('取消');
    await app.commands.get('overleafSync.transfer')();
    assert.match(app.warnings.at(-1).message, /需要连接整个项目/);
    assert.equal(connection.alive, true);
    assert.deepEqual(connection.seen, before);
    assert.ok(!connection.seen.some((kind) => kind === 'catalog' || kind === 'asset-list'));
    assert.equal(app.transfer(), undefined);
  } finally {
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('packaged browser project transfers files in both directions without text pairs', { timeout: 30000 }, async () => {
  const f = await setup(), outside = join(f.temp, 'external'), downloads = join(f.temp, 'new-download-folder');
  await rm(f.browserDir, { recursive: true });
  await rm(f.gitDir, { recursive: true });
  await rm(join(f.root, 'main.tex'));
  await mkdir(outside);
  await mkdir(downloads);
  const source = join(outside, 'local.png'), sourceBytes = Buffer.from([137, 80, 78, 71, 0, 255, 12]);
  const pdf = Buffer.from([37, 80, 68, 70, 0, 255]);
  await writeFile(source, sourceBytes);
  const app = await host(f);
  let connection, pendingPanel;
  try {
    await app.commands.get('overleafSync.browserProject')();
    connection = await peer({ assets: true });
    await until(() => app.model()?.project?.configured && !app.model()?.busy, 'zero-pair browser project connected');
    assert.deepEqual(app.model().project.rows, []);
    assert.deepEqual(decode(await readFile(join(f.browserDir, 'files.json'), 'utf8')).pairs, []);
    pendingPanel = app.commands.get('overleafSync.transfer')();
    await until(() => app.transfer()?.state()?.busy === false &&
      app.transfer()?.state()?.listing.files.some((file) => file.path === 'figures/remote.pdf'), 'browser asset list');
    const view = app.transfer();
    view.send({ kind: 'direction', value: 'download' });
    await until(() => view.state().direction === 'download' && !view.state().busy, 'browser download direction');
    view.send({ kind: 'remoteFiles', paths: ['figures/remote.pdf'] });
    await until(() => view.state().sourceLabel && !view.state().busy, 'browser remote file selected');
    app.choose([downloads]);
    view.send({ kind: 'chooseTarget' });
    await until(() => view.state().localTarget === downloads && !view.state().busy, 'browser download directory');
    view.send({ kind: 'prepare' });
    await until(() => !!view.state().plan && !view.state().busy, 'browser download plan');
    assert.equal(view.state().plan.items[0].target, join(downloads, 'remote.pdf'));
    view.send({ kind: 'execute' });
    await until(() => view.state().plan?.items[0]?.status === 'success' && !view.state().busy, 'browser file downloaded');
    assert.deepEqual(await readFile(join(downloads, 'remote.pdf')), pdf);
    view.send({ kind: 'direction', value: 'upload' });
    await until(() => view.state().direction === 'upload' && !view.state().busy, 'browser upload direction');
    app.choose([source]);
    view.send({ kind: 'chooseFiles' });
    await until(() => view.state().sourceLabel && !view.state().busy, 'external upload selected');
    view.send({ kind: 'remoteTarget', path: 'figures' });
    await until(() => view.state().remoteTarget === 'figures' && !view.state().busy, 'browser upload target');
    view.send({ kind: 'prepare' });
    await until(() => !!view.state().plan && !view.state().busy, 'browser upload plan');
    assert.equal(view.state().plan.items[0].target, 'figures/local.png');
    view.send({ kind: 'execute' });
    await until(() => view.state().plan?.items[0]?.status === 'success' && !view.state().busy, 'browser file uploaded');
    assert.deepEqual(connection.assetFiles.get('figures/local.png')?.bytes, sourceBytes);
    const replacement = Buffer.from('updated image'), second = join(outside, 'other.png');
    const same1 = join(outside, 'one', 'same.png'), same2 = join(outside, 'two', 'same.png');
    await mkdir(join(outside, 'one'));
    await mkdir(join(outside, 'two'));
    await writeFile(source, replacement);
    await writeFile(second, 'new image');
    await writeFile(same1, 'first');
    await writeFile(same2, 'second');
    app.choose([second, same1, same2]);
    view.send({ kind: 'chooseFiles' });
    await until(() => !view.state().plan && !view.state().busy, 'multiple upload selection');
    view.send({ kind: 'prepare' });
    await until(() => view.state().plan?.items.length === 4 && !view.state().busy, 'multiple upload plan');
    const item = (path) => view.state().plan.items.find((entry) => entry.source === path);
    assert.equal(item(source).conflict, 'existing');
    assert.equal(item(second).status, 'pending');
    assert.equal(item(same1).conflict, 'batch');
    assert.equal(item(same2).conflict, 'batch');
    view.send({ kind: 'batchDuplicates', action: 'skip' });
    await until(() => item(source).status === 'skipped' && !view.state().busy, 'skip upload duplicate');
    assert.equal(item(second).status, 'pending');
    assert.equal(item(same1).conflict, 'batch');
    assert.equal(item(same2).conflict, 'batch');
    assert.deepEqual(connection.assetFiles.get('figures/local.png')?.bytes, sourceBytes);
    view.send({ kind: 'prepare' });
    await until(() => item(source)?.status === 'conflict' && !view.state().busy, 'rebuild upload plan');
    view.send({ kind: 'batchDuplicates', action: 'replace' });
    await until(() => item(source).action === 'replace' && !view.state().busy, 'replace upload duplicate');
    assert.equal(item(second).action, 'transfer');
    assert.equal(item(same1).conflict, 'batch');
    assert.equal(item(same2).conflict, 'batch');
    for (const path of [same1, same2]) {
      view.send({ kind: 'decide', id: item(path).id, action: 'skip' });
      await until(() => item(path).status === 'skipped' && !view.state().busy, 'skip ambiguous source');
    }
    app.confirmOverwrite(false);
    view.send({ kind: 'execute' });
    await until(() => /已取消传输/.test(view.state().notice) && !view.state().busy, 'cancel upload overwrite');
    assert.match(app.warnings.at(-1).message, /确认覆盖 1 个文件/);
    assert.deepEqual(connection.assetFiles.get('figures/local.png')?.bytes, sourceBytes);
    assert.equal(connection.assetFiles.has('figures/other.png'), false);
    app.confirmOverwrite(true);
    view.send({ kind: 'execute' });
    await until(() => item(source).status === 'success' && item(second).status === 'success' && !view.state().busy, 'confirmed upload');
    assert.deepEqual(connection.assetFiles.get('figures/local.png')?.bytes, replacement);
    assert.equal(connection.assetFiles.get('figures/other.png')?.bytes.toString(), 'new image');
    assert.equal(connection.assetFiles.has('figures/same.png'), false);
    assert.ok(connection.seen.includes('asset-list') && connection.seen.includes('asset-open') &&
      connection.seen.includes('asset-commit'));
    assert.deepEqual(app.errors, []);
    view.panel.dispose();
    await pendingPanel;
  } finally {
    app.transfer()?.panel.dispose();
    connection?.close();
    await app.close();
    await rm(f.temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

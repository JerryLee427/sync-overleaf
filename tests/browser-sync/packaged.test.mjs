import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { checkBrowser } from '../../scripts/check-browser.mjs';
import { browserSite } from '../../scripts/browser-site.mjs';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { buildSync } = require('esbuild'),
  { unzipSync } = require('fflate');
const version = require('./package.json').version;
const configuredOrigin = browserSite();
const officialOrigin = 'https://www.overleaf.com';
const otherOrigin =
  configuredOrigin === 'https://other.example.org' ? 'https://different.example.org' : 'https://other.example.org';
const extensionId = 'knfgfamcennaklfimocpikmclgjhnphe';
const noop = () => {};
async function until(predicate, description) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    await sleep(50);
  }
  assert.fail(description());
}

// Host boundary only. The entire packaged activate(), command handlers, diff
// provider, file IO, WebSocket server and checks run unmodified.
async function host(root, home, script, bindingId) {
  const commands = new Map(),
    errors = [],
    warnings = [],
    diffs = [],
    docs = [],
    workspaceState = new Map(bindingId ? [['overleafSync.binding', bindingId]] : []);
  let sidebar,
    pick,
    selectPair = () => undefined,
    selectDirection = () => 'skip',
    heldPair,
    heldCompare,
    heldReview,
    clipboard = '',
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
        readText: async () => clipboard,
        writeText: async (s) => {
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
      showInformationMessage: async (_, opt, label) => label,
      showWarningMessage: async (message, opt, label) => {
        warnings.push({ message, opt, label });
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
      executeCommand: async (name) => assert.fail('unexpected legacy command ' + name),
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
    subscriptions: [],
    extensionUri: uri({ scheme: 'file', path: '/extension' }),
    workspaceState: { get: (key) => workspaceState.get(key), update: async (key, value) => { workspaceState.set(key, value); } },
    secrets: { get: async () => undefined },
    globalStorageUri: { fsPath: home },
  });
  return {
    diffs,
    errors,
    warnings,
    docs,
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

for (const origin of [configuredOrigin, officialOrigin]) {
test('packaged Chrome ↔ packaged VSIX, offline CM6 and real disk · ' + origin, { timeout: 100000 }, async (t) => {
  const site = origin + '/project/' + '1'.repeat(24);
  const alternateOrigin = origin === configuredOrigin ? officialOrigin : configuredOrigin;
  const alternateSite = alternateOrigin + '/project/' + '1'.repeat(24);
  const wrongProject = origin + '/project/' + '6'.repeat(24);
  const download = site + '/doc/' + '2'.repeat(24) + '/download';
  const tmp = await mkdtemp(join(tmpdir(), 'overleaf-sync-'));
  const dir = join(tmp, 'chrome'),
    root = join(tmp, 'project'),
    home = join(tmp, 'home');
  const file = join(root, 'draft.tex');
  await mkdir(root);
  await mkdir(dir);
  const zip = unzipSync(await readFile('dist/overleaf-sync-chrome-' + version + '.zip'));
  for (const [name, data] of Object.entries(zip)) {
    assert.match(name, /^[a-z]+\.(js|json|html|css)$/);
    await writeFile(join(dir, name), data);
  }
  await checkBrowser(dir);
  const manifest = JSON.parse(Buffer.from(zip['manifest.json']).toString());
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.host_permissions, [configuredOrigin + '/*', officialOrigin + '/*']);
  assert.deepEqual(manifest.content_scripts[0].matches, [configuredOrigin + '/project/*', officialOrigin + '/project/*']);
  const vsix = unzipSync(await readFile('dist/overleaf-file-sync-' + version + '.vsix'));
  const vscodePackage = JSON.parse(Buffer.from(vsix['extension/package.json']).toString());
  assert.equal(vscodePackage.version, manifest.version);
  // A genuine saved Git binding restored into this workspace must block both
  // browser entry points, even while its synchronization is paused.
  const gitId = 'a'.repeat(24), gitHome = join(tmp, 'git-home');
  const binding = {
    version: 1, project: gitId, root: await realpath(root), pairs: [],
    mode: 'preview', minutes: 5, paused: true,
  };
  const data = JSON.stringify(binding);
  await mkdir(join(gitHome, gitId), { recursive: true });
  await writeFile(join(gitHome, gitId, 'binding.json'), JSON.stringify({
    version: 1, data, hash: createHash('sha256').update(data).digest('hex'),
  }));
  const gitHost = await host(root, gitHome, Buffer.from(vsix['extension/dist/extension.cjs']).toString(), gitId);
  gitHost.pick(() => undefined);
  await gitHost.runRaw('bindings');
  assert.equal(JSON.parse(JSON.parse(await readFile(join(gitHome, gitId, 'binding.json'), 'utf8')).data).paused, true);
  gitHost.accept(false);
  for (const command of ['Connect', 'Project']) {
    await gitHost.run(command);
    assert.match(gitHost.warnings.at(-1).message, /已连接 Overleaf Git/);
    assert.deepEqual(gitHost.errors, []);
    assert.equal(gitHost.clip(), '', 'a blocked connection must not issue a pairing code');
  }
  let api = await host(root, home, Buffer.from(vsix['extension/dist/extension.cjs']).toString());
  t.after(async () => {
    await api.run('Disconnect');
  });
  const fixture = buildSync({
    entryPoints: ['tests/browser-sync/offline.jsx'],
    bundle: true,
    platform: 'browser',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].text;
  const browser = await chromium.launchPersistentContext(join(tmp, 'profile'), {
    ...(process.env.SYNC_TEST_BROWSER ? { executablePath: process.env.SYNC_TEST_BROWSER } : { channel: 'chromium' }),
    headless: true,
    args: [
      '--disable-extensions-except=' + dir,
      '--load-extension=' + dir,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--use-mock-keychain',
      '--password-store=basic',
    ],
  });
  t.after(async () => {
    await browser.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const tab = browser.pages()[0];
  const messages = [];
  browser.on('page', (page) => page.on('pageerror', (err) => messages.push(err.message)));
  let remote = '',
    mode = 'save',
    reads = 0;
  // Simulate the site's own save pipeline independently of download GETs.
  const main = '2'.repeat(24),
    sub = '3'.repeat(24),
    extra = '4'.repeat(24);
  const copies = new Map([
    [sub, 'sub document\n'],
    [extra, 'extra document\n'],
  ]);
  await tab.exposeFunction('openFixture', (doc) => (doc === main ? remote : copies.get(doc)));
  await tab.exposeFunction('submitToFixture', (text, doc) => {
    if (doc !== main) {
      if (mode === 'save') copies.set(doc, text);
      return;
    }
    if (mode === 'save') remote = text;
  });
  await browser.route('**/*', async (route) => {
    const url = route.request().url();
    if (url === otherOrigin + '/project/' + '1'.repeat(24))
      return route.fulfill({ contentType: 'text/html', body: '<p>Other site</p>' });
    if (url === origin + '/project/list')
      return route.fulfill({ contentType: 'text/html', body: '<p>Offline list</p>' });
    if (url.startsWith('chrome-extension://')) return route.continue();
    if (url === site + '?project' || url === site || url === site + '?legacy' || url === alternateSite + '?project' || url === wrongProject + '?project')
      return route.fulfill({
        contentType: 'text/html',
        body: '<div id="root"></div><script src="/fake.js"></script>',
      });
    if (url === origin + '/fake.js' || url === alternateOrigin + '/fake.js')
      return route.fulfill({ contentType: 'text/javascript', body: fixture });
    for (const [doc, body] of copies)
      if (url === site + '/doc/' + doc + '/download') {
        assert.equal(route.request().method(), 'GET');
        return route.fulfill({
          contentType: 'text/plain',
          headers: {
            'Content-Disposition':
              'attachment; filename="' + (doc === extra ? 'extra.tex' : 'main.tex') + '"',
          },
          body,
        });
      }
    if (url === download || url === alternateSite + '/doc/' + main + '/download' || url === wrongProject + '/doc/' + main + '/download') {
      reads++;
      if (mode === 'html') return route.fulfill({ contentType: 'text/html', body: '<html>Sign in</html>' });
      assert.equal(route.request().method(), 'GET');
      return route.fulfill({
        contentType: 'text/plain; charset=utf-8',
        headers: { 'Content-Disposition': 'attachment; filename="main.tex"' },
        body: remote,
      });
    }
    await route.abort();
  });
  tab.on('pageerror', (e) => messages.push(e.message));
  await tab.goto(otherOrigin + '/project/' + '1'.repeat(24));
  assert.equal(await tab.evaluate(() => typeof window.__overleafSyncEditorV1), 'undefined');
  await tab.goto(origin + '/project/list');
  assert.equal(await tab.evaluate(() => typeof window.__overleafSyncEditorV1), 'undefined');
  await tab.goto(site);
  await tab.waitForFunction(() => !!window.fixture);
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  const id = await worker.evaluate(
    async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id,
  );
  const initial = await tab.evaluate(() => window.fixture.model.getSnapshot());
  remote = initial;
  const local = initial.replace('标题', '本地标题');
  const crlf = (s) => s.replaceAll('\n', '\r\n');
  await writeFile(file, crlf(local));
  const pair = async (project = false, alreadyStarted = false, expectFailure = false,
    scope = project ? 'project' : 'single', expectedScope = scope) => {
    const before = api.diffs.length;
    if (!alreadyStarted) await api.run(project ? 'Project' : 'Connect');
    assert.match(api.clip(), /^OL1-/, api.errors.join());
    const panel = await browser.newPage();
    panel.on('console', (msg) => messages.push(msg.text()));
    await panel.goto('chrome-extension://' + extensionId + '/pair.html#' + id);
    await panel
      .waitForFunction(
        () => !document.querySelector('form').hidden || document.querySelector('#status').textContent,
        undefined,
        { timeout: 3500 },
      )
      .catch(async () => assert.fail([await panel.locator('body').innerText(), messages].join()));
    assert.equal(await panel.locator('form').isVisible(), true, await panel.locator('body').innerText());
    assert.equal(await panel.locator('input[name="scope"][value="project"]').isChecked(), true,
      'project scope must be selected by default');
    if (process.env.OVERLEAF_PAIR_SCREENSHOTS && origin === configuredOrigin && before === 0) {
      await mkdir(process.env.OVERLEAF_PAIR_SCREENSHOTS, { recursive: true });
      await panel.setViewportSize({ width: 820, height: 900 });
      await panel.emulateMedia({ colorScheme: 'light' });
      assert.equal(await panel.locator('#code').inputValue(), '', 'screenshots must not contain a pairing code');
      await panel.screenshot({ path: join(process.env.OVERLEAF_PAIR_SCREENSHOTS, 'chrome-project.png'), fullPage: true });
      await panel.locator('input[name="scope"][value="single"]').check();
      await panel.screenshot({ path: join(process.env.OVERLEAF_PAIR_SCREENSHOTS, 'chrome-single.png'), fullPage: true });
      await panel.locator('input[name="scope"][value="project"]').check();
    }
    if (process.env.OVERLEAF_SYNC_UI_OUTPUT && before === 0) {
      await panel.waitForFunction(() => document.querySelector('#result').dataset.tone === 'good');
      for (const [width, colorScheme] of [
        [820, 'light'],
        [820, 'dark'],
        [340, 'light'],
        [340, 'dark'],
      ]) {
        await panel.setViewportSize({ width, height: 680 });
        await panel.emulateMedia({ colorScheme });
        assert(
          await panel.evaluate(
            () =>
              document.documentElement.scrollWidth <= innerWidth &&
              document.querySelector('#result').getBoundingClientRect().bottom < innerHeight,
          ),
        );
        assert.equal(await panel.locator('details[open]').count(), 0);
        await panel.screenshot({
          path: join(process.env.OVERLEAF_SYNC_UI_OUTPUT, 'chrome-' + width + '-' + colorScheme + '.png'),
          fullPage: false,
        });
      }
      const details = panel.getByText('只读诊断', { exact: true });
      await details.click();
      assert(await panel.locator('#checks').isVisible());
      await details.click();
    }
    if (scope === 'single') await panel.locator('input[name="scope"][value="single"]').check();
    await panel.fill('#code', api.clip());
    await panel.locator('form button').click();
    await until(
      () => expectFailure ? api.errors.length > 0 : (expectedScope === 'project' ? /已检查|尚未配对/.test(api.model()?.state) : api.diffs.length > before),
      () => [messages, api.errors].flat().join(),
    );
    assert.equal(api.clip(), '');
    if (!expectFailure) {
      assert.equal(await panel.locator('input[name="scope"][value="' + expectedScope + '"]').isChecked(), true,
        'the selected scope should match the session');
      assert.equal(await panel.locator('input[name="scope"][value="' + expectedScope + '"]').isDisabled(), true,
        'scope cannot be changed during a session');
    }
    return panel;
  };
  // The legacy single-file command remains supported, but an incompatible
  // project choice must be rejected without widening its scope.
  await api.run('Connect');
  const oldCommand = await browser.newPage();
  oldCommand.on('console', (msg) => messages.push(msg.text()));
  await oldCommand.goto('chrome-extension://' + extensionId + '/pair.html#' + id);
  await oldCommand.fill('#code', api.clip());
  await oldCommand.locator('form button').click();
  await oldCommand.waitForFunction(() => /仅允许连接当前文件/.test(document.querySelector('#status').textContent), undefined, { timeout: 5000 });
  assert.equal(await oldCommand.locator('input[name="scope"][value="project"]').isChecked(), true);
  assert.equal(api.diffs.length, 0, 'rejected project scope must not read a local file');
  assert.equal(await readFile(file, 'utf8'), crlf(local));
  await oldCommand.close();
  await api.run('Disconnect');
  const panel = await pair();
  api.pick(() => undefined);
  await api.runRaw('bindings');
  assert.equal(api.model().connected, true, 'viewing and cancelling bindings must keep Chrome connected');
  api.pick(undefined);
  await api.run('Project');
  assert.match(api.errors.pop(), /先断开当前浏览器连接/);
  assert.deepEqual(api.diffs.at(-1).slice(0, 2), [local, initial]);
  assert.equal(api.model().source, origin === officialOrigin ? 'Overleaf 官网' : '第三方平台');
  assert.match(api.diffs.at(-1)[3].source, origin === officialOrigin ? /Overleaf 官网/ : /第三方平台/);
  assert.match(api.diffs.at(-1)[2], /首次/);
  assert.ok(reads >= 1);
  await panel.getByText('只读诊断', { exact: true }).click();
  assert.match(await panel.locator('#checks').innerText(), /getInflightOp = false/);
  if (origin === officialOrigin) {
    const checks = await panel.locator('#checks').innerText();
    for (const item of [
      'trackChanges = false', 'wantTrackChanges = false', 'getTrackingChanges = false',
      'track_changes_as = false', 'historyOT = false', 'ranges.comments = false', 'ranges.changes = false',
      'reviewContextVerified = true', 'reviewContextConflict = false',
    ]) assert.ok(checks.includes(item), 'official fixture must reproduce diagnostic ' + item);
    assert.equal(await tab.evaluate(() => window.fixture.features.trackChanges), true);
    assert.match(await panel.locator('#result').innerText(), /可双向/);
  }
  assert.doesNotMatch(await panel.locator('#checks').innerText(), /main.tex|标题|22222222|OL1-/);
  assert.match(await panel.locator('#result').innerText(), /独立下载.*一致/);
  await tab.evaluate(() => {
    delete window.fixture.state.write;
    window.fixture.state.permissionsLevel = 'owner';
    delete window.fixture.state.showVisual;
    window.fixture.state.storeVisual = false;
  });
  await api.run('Check');
  assert.match(api.diffs.at(-1)[2], /首次/);
  await tab.evaluate(() => {
    delete window.fixture.state.permissionsLevel;
    window.fixture.state.write = true;
    window.fixture.state.showVisual = false;
  });
  api.accept(false);
  await api.run('Push');
  api.accept(true);
  const log = () => tab.evaluate(() => window.fixture.log);
  assert.deepEqual(await log(), []);
  await api.run('Push');
  assert.deepEqual(api.errors, []);
  assert.deepEqual(await log(), [[{ from: 0, to: 0, insert: '本地' }]]);
  assert.equal(remote, local);
  assert.match(api.diffs.at(-1)[2], /已核对/);
  await api.run('Check');
  assert.equal((await log()).length, 1);
  assert.ok(await tab.evaluate(() => window.fixture.undo()));
  assert.equal(await tab.evaluate(() => window.fixture.model.getSnapshot()), initial);
  assert.ok(await tab.evaluate(() => window.fixture.redo()));
  assert.equal(await tab.evaluate(() => window.fixture.model.getSnapshot()), local);
  await tab.evaluate(() => window.fixture.edit('% 网页\n'));
  await api.run('Check');
  await tab.evaluate(() => {
    window.fixture.state.write = false;
  });
  await api.run('Check');
  assert.match(await panel.locator('#result').innerText(), /仅可拉取/);
  await api.run('Push');
  assert.match(api.errors.pop(), /禁止/);
  await api.run('Pull');
  await tab.evaluate(() => {
    window.fixture.state.write = true;
  });
  assert.deepEqual(api.errors, []);
  assert.equal(await readFile(file, 'utf8'), crlf('% 网页\n' + local));
  assert.match(api.diffs.at(-1)[2], /已核对/);
  await api.run('Backups');
  assert.match(api.diffs.at(-1)[2], /备份/);
  await writeFile(file, crlf('% 新修改\n' + local));
  await api.run('Check');
  await tab.evaluate(() => window.fixture.edit('concurrent'));
  await api.run('Push');
  assert.match(api.errors.pop(), /变化/);
  assert.equal((await log()).length, 5);
  await api.run('Check');
  assert.match(api.diffs.at(-1)[2], /冲突/);
  api.docs.push({ uri: { scheme: 'file', fsPath: file }, version: 7, isDirty: true, getText: () => '' });
  await api.run('Pull');
  assert.match(api.errors.pop(), /变化/);
  api.docs.pop();
  assert.equal(await readFile(file, 'utf8'), crlf('% 新修改\n' + local));
  for (const key of ['trackChanges', 'wantTrackChanges', 'modelTrackingChanges', 'trackingAs', 'changes', 'showVisual', 'pending', 'comments', 'review']) {
    await tab.evaluate((k) => {
      const f = window.fixture;
      if (k === 'comments') f.model.ranges.comments.push('comment');
      else if (k === 'changes') f.model.ranges.changes.push('change');
      else if (k === 'trackingAs') f.model.track_changes_as = 'user';
      else if (k === 'review') f.state.permissionsLevel = 'review';
      else f.state[k] = k !== 'write';
    }, key);
    await api.run('Check');
    assert.match(api.diffs.at(-1)[2], /仅预览/, key);
    await api.run('Push');
    assert.match(api.errors.pop(), /禁止/);
    await tab.evaluate((k) => {
      const f = window.fixture;
      f.model.ranges.comments = [];
      f.model.ranges.changes = [];
      f.model.track_changes_as = null;
      delete f.state.permissionsLevel;
      f.state[k] = k === 'write';
    }, key);
  }
  if (origin === officialOrigin) {
    const before = await log();
    await tab.evaluate(() => {
      delete window.fixture.state.setTrackChanges;
      delete window.fixture.state.setWantTrackChanges;
    });
    await api.run('Check');
    assert.match(api.diffs.at(-1)[2], /仅预览/, 'unverified review context must fail closed');
    await api.run('Push');
    assert.match(api.errors.pop(), /禁止/);
    assert.deepEqual(await log(), before);
    await tab.evaluate(() => {
      window.fixture.state.setTrackChanges = () => {};
      window.fixture.state.setWantTrackChanges = () => {};
    });
    for (const state of ['unknown-intent', 'unknown-model']) {
      await tab.evaluate((value) => {
        const f = window.fixture;
        if (value === 'unknown-intent') f.state.wantTrackChanges = undefined;
        else f.model.getTrackingChanges = () => undefined;
      }, state);
      await api.run('Check');
      assert.match(api.diffs.at(-1)[2], /仅预览/, state + ' must fail closed');
      await api.run('Push');
      assert.match(api.errors.pop(), /禁止/);
      assert.deepEqual(await log(), before);
      await tab.evaluate(() => {
        window.fixture.state.wantTrackChanges = false;
        window.fixture.model.getTrackingChanges = () => window.fixture.state.modelTrackingChanges;
      });
    }
    for (const state of ['history', 'unknown', 'conflict']) {
      await tab.evaluate((value) => {
        const { model } = window.fixture;
        model.isHistoryOT = value === 'history' ? () => true : value === 'conflict' ? () => false : undefined;
        model.shareDoc = value === 'conflict' ? { otType: 'history-ot' } : undefined;
      }, state);
      await api.run('Check');
      assert.match(api.diffs.at(-1)[2], /仅预览/, state + ' must not silently become writable');
      await api.run('Push');
      assert.match(api.errors.pop(), /禁止/);
      assert.deepEqual(await log(), before);
    }
    await tab.evaluate(() => { window.fixture.model.isHistoryOT = () => false; delete window.fixture.model.shareDoc; });
    for (const state of ['buffered', 'missing']) {
      await tab.evaluate((value) => {
        window.fixture.model.hasBufferedOps = value === 'buffered' ? () => true : undefined;
      }, state);
      await api.run('Check');
      assert.match(api.diffs.at(-1)[2], /仅预览/, state + ' buffer state must not become writable');
      await api.run('Push');
      assert.match(api.errors.pop(), /禁止/);
      assert.deepEqual(await log(), before);
    }
    await tab.evaluate(() => { window.fixture.model.hasBufferedOps = () => false; });
    const projectBefore = await tab.evaluate(() => window.fixture.treeContext.projectId);
    for (const state of ['missing', 'conflict']) {
      await tab.evaluate((value) => {
        if (value === 'missing') delete window.fixture.treeContext.projectId;
        else window.fixture.treeContext.projectId = '9'.repeat(24);
      }, state);
      await api.run('Check');
      assert.match(api.diffs.at(-1)[2], /仅预览/, state + ' project identity must not become writable');
      await api.run('Push');
      assert.match(api.errors.pop(), /禁止/);
      assert.deepEqual(await log(), before);
    }
    await tab.evaluate((value) => { window.fixture.treeContext.projectId = value; }, projectBefore);
  }
  mode = 'html';
  await api.run('Check');
  assert.match(await panel.locator('#result').innerText(), /HTML/);
  assert.match(api.diffs.at(-1)[2], /仅预览/);
  mode = 'save';
  await api.run('Check');
  mode = 'freeze';
  await api.run('Push');
  assert.match(api.errors.pop(), /网页已写入.*待核验/);
  const count = (await log()).length;
  assert.equal(count, 6);
  await api.run('Check');
  assert.match(api.diffs.at(-1)[2], /待核验/);
  await api.run('Push');
  assert.match(api.errors.pop(), /禁止/);
  await panel.close();
  await sleep(120);
  mode = 'save';
  remote = '% 新修改\n' + local;
  const next = await pair();
  assert.match(api.diffs.at(-1)[2], /已核对/);
  assert.equal((await log()).length, count);
  await writeFile(file, crlf('next\n' + local));
  await api.run('Check');
  // Same file name and contents, but the store is already on a different ID.
  await tab.evaluate(() => {
    window.fixture.state.id = window.fixture.other;
  });
  await api.run('Push');
  assert.match(api.errors.pop(), /断开/);
  await next.close();
  await tab.evaluate(() => {
    window.fixture.state.id = window.fixture.model.doc_id;
  });
  const replaced = await pair();
  await tab.evaluate(() => window.fixture.replace());
  await api.run('Push');
  assert.match(api.errors.pop(), /断开/);
  assert.equal((await log()).length, count);
  await replaced.close();
  await tab.goto(site + '?legacy');
  await tab.waitForFunction(() => !!window.fixture);
  const legacy = await pair();
  assert.match(api.diffs.at(-1)[2], /仅预览/);
  assert.equal(api.diffs.at(-1)[1], initial);
  await legacy.close();
  await sleep(100);
  await tab.goto(site + '?project');
  await tab.waitForFunction(() => !!window.fixture);
  await tab.evaluate(() => {
    for (const [i, name] of ['references.bib', 'README.md', 'notes.txt', 'template.cls', 'generated.bbl'].entries())
      window.fixture.treeContext.fileTreeData.docs.push({ _id: (i + 7).toString(16).repeat(24), name });
  });
  remote = initial;
  const a = join(root, 'main.tex'),
    b = join(root, 'sub/main.tex'),
    c = join(root, 'extra.tex');
  await mkdir(join(root, 'sub'));
  for (const p of [a, b, c]) await writeFile(p, '');
  const pairingInputs = [];
  api.pairing((data) => { pairingInputs.push(data); return undefined; });
  const projectPanel = await pair(true);
  await api.run('Connect');
  assert.match(api.errors.pop(), /先断开当前浏览器连接/);
  const rows = () => api.model().project.rows;
  assert.equal(api.model().project.site, origin);
  assert.deepEqual(rows(), []);
  for (const name of ['main.tex', 'references.bib', 'README.md', 'notes.txt', 'template.cls'])
    assert.ok(pairingInputs[0].files.some((file) => file.path === name), `${name} must appear in browser inventory`);
  assert.ok(!pairingInputs[0].files.some((file) => file.path === 'generated.bbl'));
  assert.ok(pairingInputs[0].pairs.length > 0, 'initial path recommendations must be visible before cancellation');
  api.pairing((data) => ({
    pairs: [...data.pairs, { local: 'extra.tex', ...data.files.find((file) => file.documentId === extra) }],
    excluded: data.excluded,
  }));
  await api.run('Manage');
  assert.deepEqual(
    rows().map((r) => r.documentId),
    [main, sub, extra],
    api.errors.join(),
  );
  assert.ok(rows().every((r) => r.status.includes('首次')));
  assert.ok(api.model().project.checked && rows().every((r) => r.kind === 'first'));
  api.pick((items) => items.find((i) => i === '查看项目详情' || i === '查看配对详情'));
  await api.settings();
  await api.run('More', 'sub/main.tex');
  assert.deepEqual(api.errors, []);
  await api.run('Sync');
  assert.equal(await readFile(a, 'utf8'), '');
  api.direction(() => undefined);
  await api.run('Review', 'main.tex');
  assert.equal(await readFile(a, 'utf8'), '', 'closing the comparison must not choose a direction');
  const reviewed = api.diffs.length;
  api.pick((items, opt) => (opt.canPickMany ? items : undefined));
  api.direction(() => 'pull');
  await api.run('Batch');
  assert.deepEqual(api.errors, []);
  assert.equal(api.diffs.length, reviewed + 3);
  const byLocal = new Map(api.diffs.slice(reviewed).map((row) => [row[3].localPath, row[3]]));
  assert.deepEqual([...byLocal.keys()].sort(), ['extra.tex', 'main.tex', 'sub/main.tex']);
  for (const [name, path, expected] of [
    ['main.tex', 'main.tex', initial],
    ['sub/main.tex', 'sub/main.tex', copies.get(sub)],
    ['extra.tex', 'sub/nested/extra.tex', copies.get(extra)],
  ]) {
    const data = byLocal.get(name);
    assert.equal(data.localPath, name);
    assert.equal(data.remotePath, path);
    assert.equal(data.local, '', name + ' must show the local file on the left');
    assert.equal(data.remote, expected, name + ' must show the corresponding remote file on the right');
  }
  const trace = await projectPanel.locator('#navigation').textContent();
  assert.match(trace, /同目标 3 .*重复通知 2 .*异目标 0/);
  assert.match(trace, /stable = true/);
  assert.doesNotMatch(trace, /main.tex|标题|22222222|OL1-/);
  assert.equal(await readFile(a, 'utf8'), remote);
  assert.equal(await readFile(b, 'utf8'), copies.get(sub));
  assert.equal(await readFile(c, 'utf8'), copies.get(extra));
  assert.deepEqual(await log(), []);
  assert.equal(await tab.evaluate(() => window.fixture.model.doc_id), main);
  api.pick((items) => items.find((i) => i.mode === 'receive'));
  await api.run('Mode');
  await writeFile(a, '% local main\n' + initial);
  await writeFile(b, '% local sub\n' + copies.get(sub));
  await api.run('Sync');
  assert.equal((await log()).length, 0);
  assert.equal(rows()[1].status, '本地已改 · 待推送');
  api.pick((items) => items.find((i) => i.mode === 'auto'));
  await api.run('Mode');
  copies.set(extra, '% remote\n' + copies.get(extra));
  await api.run('Sync');
  assert.deepEqual(api.errors, []);
  assert.equal((await log()).length, 2);
  assert.equal(await readFile(a, 'utf8'), remote);
  assert.equal(await readFile(b, 'utf8'), copies.get(sub));
  assert.equal(await readFile(c, 'utf8'), copies.get(extra));
  assert.ok(rows().every((r) => r.status === '已一致'));
  await api.run('Disconnect');
  await projectPanel.close();
  api.pick(() => assert.fail('should reuse saved mappings'));
  let reconnected = await pair(true);
  assert.equal(rows().length, 3);
  assert.equal(api.model().project.mode, '自动双向');
  // The recovery button ends only the old session and offers a pairing code
  // pinned to the same site and project, retaining mappings and content.
  const beforeReconnectRows = rows().map((r) => [r.local, r.path, r.documentId]);
  const beforeReconnectContent = await readFile(a, 'utf8');
  const beforeReconnectRemote = remote;
  await api.run('Disconnect', 'reconnect');
  assert.match(api.clip(), /^OL1-/);
  await reconnected.close();
  reconnected = await pair(true, true);
  assert.deepEqual(rows().map((r) => [r.local, r.path, r.documentId]), beforeReconnectRows);
  assert.equal(api.model().project.mode, '自动双向');
  assert.equal(await readFile(a, 'utf8'), beforeReconnectContent);
  assert.equal(remote, beforeReconnectRemote);
  api.pairing(() => 'hold');
  const oldMappings = rows().map((r) => [r.local, r.path, r.documentId]);
  const heldManage = api.run('Manage');
  await until(() => api.heldPair(), () => 'pairing view did not open');
  assert.equal(api.model().busy, false, 'waiting for a pairing response must release busy');
  await api.run('Check');
  const held = api.heldPair();
  held.receive({ kind: 'save', pairs: held.data.pairs, excluded: held.data.excluded });
  await heldManage;
  assert.match(api.errors.pop(), /状态已变化/);
  assert.deepEqual(rows().map((r) => [r.local, r.path, r.documentId]), oldMappings);
  await writeFile(b, 'local conflict\n' + copies.get(sub));
  copies.set(sub, 'remote conflict\n' + copies.get(sub));
  await api.run('Sync');
  assert.match(rows()[1].status, /冲突/);
  assert.equal(rows()[1].kind, 'conflict');
  assert.equal((await log()).length, 2);
  const beforeConflict = await readFile(b, 'utf8');
  api.direction(() => 'hold');
  const heldReview = api.run('Review', 'sub/main.tex');
  await until(() => api.heldCompare(), () => 'comparison view did not open');
  assert.equal(api.model().busy, false, 'waiting for a comparison response must release busy');
  await api.run('Check');
  api.heldCompare().receive({ kind: 'decide', decision: 'pull' });
  await heldReview;
  assert.match(api.errors.pop(), /状态已变化/);
  assert.equal(await readFile(b, 'utf8'), beforeConflict, 'stale comparison must not write local file');
  api.direction(() => 'pull');
  await api.run('Review', 'sub/main.tex');
  assert.equal(await readFile(b, 'utf8'), copies.get(sub));
  api.pairing((data) => ({
    pairs: data.pairs.map((p) => p.documentId === extra ? { ...p, local: 'draft.tex' } : p),
    excluded: [...data.excluded, 'extra.tex'].filter((p) => p !== 'draft.tex'),
  }));
  await api.run('Manage');
  assert.deepEqual(api.errors, []);
  assert.equal(rows()[2].local, 'draft.tex');
  await tab.evaluate(() => (window.tree.folders[0].folders[0].docs[0]._id = '5'.repeat(24)));
  await api.run('Check');
  assert.match(rows()[2].status, /ID/);
  await writeFile(b, '% blocked\n' + copies.get(sub));
  // Change the selected Chrome tab while openDocWithId is still pending.
  const switching = api.run('Sync');
  await tab.waitForFunction(() => window.fixture.state.opening);
  await worker.evaluate((id) => chrome.tabs.update(id, { active: true }), id);
  await switching;
  assert.match(api.errors.pop(), /已停止/);
  assert.equal((await log()).length, 2);
  await tab.waitForFunction(() => !window.fixture.state.opening);
  await tab.evaluate(async (id) => window.fixture.state.openDocWithId(id), main);
  await tab.waitForFunction(() => !window.fixture.state.opening);
  await api.run('Check');
  await tab.evaluate(() => (window.fixture.state.foreign = true));
  await api.run('Sync');
  assert.match(api.errors.pop(), /出现非目标文档/);
  await tab.waitForFunction(() => !window.fixture.state.opening);
  await tab.evaluate(async (id) => {
    window.fixture.state.foreign = false;
    await window.fixture.state.openDocWithId(id);
  }, main);
  await tab.waitForFunction(() => !window.fixture.state.opening);
  await api.run('Check');
  const failure = await reconnected.locator('#failure').textContent();
  assert.match(failure, /异目标 1/);
  assert.match(failure, /打开接口 rejected/);
  assert.equal((await log()).length, 2);
  // A timed-out save holds the whole workspace until this pair is rechecked.
  mode = 'freeze';
  await writeFile(a, '% pending\n' + remote);
  await api.run('Sync');
  assert.match(api.errors.pop(), /网页已写入.*待核验/);
  assert.equal((await log()).length, 3);
  await api.run('Sync');
  assert.equal((await log()).length, 3);
  mode = 'save';
  remote = await tab.evaluate(() => window.fixture.model.getSnapshot());
  await api.run('Review', 'main.tex');
  assert.deepEqual(api.errors, []);
  assert.equal(rows()[0].status, '已一致');
  await tab.evaluate((id) => (window.fixture.state.protect = id), sub);
  await api.run('Sync');
  assert.match(api.errors.pop(), /已停止/);
  assert.equal((await log()).length, 3);
  api.pairing(() => 'hold');
  const disconnectedManage = api.run('Manage');
  await until(() => api.heldPair(), () => 'pairing view did not open before disconnect');
  const beforeDisconnect = api.heldPair();
  await reconnected.close();
  await until(() => !api.model()?.connected, () => 'closing Chrome did not disconnect');
  beforeDisconnect.receive({ kind: 'save', pairs: beforeDisconnect.data.pairs, excluded: beforeDisconnect.data.excluded });
  await disconnectedManage;
  assert.match(api.errors.pop(), /状态已变化/);
  api.pairing(() => assert.fail('previous mapping must survive a stale disconnected panel'));
  const finalPanel = await pair(true);
  assert.deepEqual(rows().map((r) => [r.local, r.path, r.documentId]), [
    ['main.tex', 'main.tex', main],
    ['sub/main.tex', 'sub/main.tex', sub],
    ['draft.tex', 'sub/nested/extra.tex', extra],
  ]);
  await finalPanel.close();
  await until(() => !api.model()?.connected, () => 'original site did not disconnect');

  // Both deployments intentionally use the same project and document IDs and
  // the same local workspace. The alternate site must not inherit mappings.
  await tab.goto(alternateSite + '?project');
  await tab.waitForFunction(() => !!window.fixture);
  remote = await tab.evaluate(() => window.fixture.model.getSnapshot());
  let freshPairing;
  api.pairing((data) => { freshPairing = data; return undefined; });
  const alternatePanel = await pair(true);
  assert.ok(freshPairing, 'a different origin with identical project ID must request a new mapping');
  assert.equal(api.model().project.site, alternateOrigin);
  assert.equal(api.model().source, alternateOrigin === officialOrigin ? 'Overleaf 官网' : '第三方平台');
  assert.deepEqual(rows(), []);
  await alternatePanel.close();
  await until(() => !api.model()?.connected, () => 'alternate site did not disconnect');

  await tab.goto(site + '?project');
  await tab.waitForFunction(() => !!window.fixture);
  remote = await tab.evaluate(() => window.fixture.model.getSnapshot());
  api.pairing(() => assert.fail('original site mappings must remain after trying another origin'));
  const restoredPanel = await pair(true);
  assert.equal(api.model().project.site, origin);
  assert.deepEqual(rows().map((r) => [r.local, r.path, r.documentId]), [
    ['main.tex', 'main.tex', main],
    ['sub/main.tex', 'sub/main.tex', sub],
    ['draft.tex', 'sub/nested/extra.tex', extra],
  ]);
  await restoredPanel.close();
  await until(() => !api.model()?.connected, () => 'original site did not disconnect before migration');

  // Reopen the same site/project in another workspace. Cancellation at either
  // confirmation or mapping leaves the old serialized relation untouched.
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const originalRoot = await realpath(root);
  const oldRecord = join(home, 'browser', hash(originalRoot.normalize('NFC').toLowerCase()),
    'project-' + hash(JSON.stringify([origin, '1'.repeat(24)])), 'files.json');
  const oldBytes = await readFile(oldRecord);
  const oldContent = await readFile(a, 'utf8');
  // The common browser entry can select one file at the Chrome pairing page.
  // A temporary single-file session must keep the saved project mapping and
  // must not enumerate or edit the other local or remote files.
  let singlePicks = 0;
  // The preceding project conflict used "pull". The unified single-file
  // comparison is actionable too, so leave this read-only scenario on skip.
  api.direction(() => 'skip');
  api.pick((items) => {
    singlePicks++;
    assert.ok(items.includes('draft.tex'), 'single-file mode should offer saved local files');
    return 'draft.tex';
  });
  const oldSub = await readFile(b, 'utf8');
  const oldExtra = await readFile(c, 'utf8');
  const priorRemote = await log();
  const oneFile = await pair(true, false, false, 'single');
  assert.equal(singlePicks, 1, 'single mode should ask for one local file after pairing');
  assert.equal(api.model().project, undefined, 'single mode must not create a project session');
  assert.equal(api.diffs.at(-1)[3].localPath, 'draft.tex');
  assert.deepEqual(await readFile(oldRecord), oldBytes, 'single-file mode must preserve the project mapping');
  assert.equal(await readFile(b, 'utf8'), oldSub);
  assert.equal(await readFile(c, 'utf8'), oldExtra);
  assert.deepEqual(await log(), priorRemote);
  await oneFile.close();
  await until(() => !api.model()?.connected, () => 'single file session did not disconnect');

  // Closing the local file picker after the unified connection must leave the
  // old mappings and documents intact, with no lingering active connection.
  let cancelledFilePick = false;
  api.pick(() => { cancelledFilePick = true; return undefined; });
  await api.run('Project');
  assert.match(api.clip(), /^OL1-/);
  const noFile = await browser.newPage();
  noFile.on('console', (msg) => messages.push(msg.text()));
  await noFile.goto('chrome-extension://' + extensionId + '/pair.html#' + id);
  await noFile.locator('input[name="scope"][value="single"]').check();
  await noFile.fill('#code', api.clip());
  await noFile.locator('form button').click();
  await until(() => cancelledFilePick, () => 'local file selection did not appear');
  await until(() => !api.model()?.connected, () => 'cancelling the local file picker did not disconnect');
  assert.deepEqual(await readFile(oldRecord), oldBytes, 'cancelling single-file selection must preserve the project mapping');
  assert.equal(await readFile(a, 'utf8'), oldContent);
  assert.equal(await readFile(b, 'utf8'), oldSub);
  assert.equal(await readFile(c, 'utf8'), oldExtra);
  assert.deepEqual(await log(), priorRemote);
  await noFile.close();

  // Reopening as a project still reuses all saved mappings.
  api.pick(undefined);
  api.pairing(() => assert.fail('single-file use must preserve project mappings'));
  const afterSingle = await pair(true);
  assert.deepEqual(rows().map((r) => [r.local, r.path, r.documentId]), [
    ['main.tex', 'main.tex', main],
    ['sub/main.tex', 'sub/main.tex', sub],
    ['draft.tex', 'sub/nested/extra.tex', extra],
  ]);
  await afterSingle.close();
  await until(() => !api.model()?.connected, () => 'project session did not disconnect after single-file use');
  const otherRoot = join(tmp, 'other-project');
  await mkdir(otherRoot);
  await writeFile(join(otherRoot, 'main.tex'), 'other local\n');
  api = await host(otherRoot, home, Buffer.from(vsix['extension/dist/extension.cjs']).toString());
  const openSavedBinding = async () => {
    api.pick((items) => {
      const detail = items.find((item) => item.command === 'detail' && item.binding?.site === origin);
      if (detail) return detail;
      const reconnect = items.find((item) => item.command === 'reconnect');
      assert.ok(reconnect, 'saved binding should offer reconnection without a pending write');
      return reconnect;
    });
    await api.runRaw('bindings');
    assert.match(api.clip(), /^OL1-/, 'binding manager must start the selected target');
  };
  for (const [wrong, expected] of [[alternateSite, /站点.*不符/], [wrongProject, /项目.*不符/]]) {
    await openSavedBinding();
    await tab.goto(wrong + '?project');
    await tab.waitForFunction(() => !!window.fixture);
    remote = await tab.evaluate(() => window.fixture.model.getSnapshot());
    const rejected = await pair(true, true, true);
    assert.match(api.errors.pop(), expected);
    assert.deepEqual(await readFile(oldRecord), oldBytes, 'wrong target must preserve the old binding');
    await rejected.close();
    await api.run('Disconnect');
  }
  await tab.goto(site + '?project');
  await tab.waitForFunction(() => !!window.fixture);
  remote = await tab.evaluate(() => window.fixture.model.getSnapshot());
  api.pick(undefined);
  api.accept(false);
  const declined = await pair(true);
  assert.match(api.warnings.at(-1).message, /已有同步绑定/);
  assert.deepEqual(await readFile(oldRecord), oldBytes);
  await declined.close();
  await until(() => !api.model()?.connected, () => 'declined migration did not disconnect');
  api.accept(true);
  api.pairing(() => undefined);
  await openSavedBinding();
  const rejectedScope = await browser.newPage();
  rejectedScope.on('console', (msg) => messages.push(msg.text()));
  await rejectedScope.goto('chrome-extension://' + extensionId + '/pair.html#' + id);
  await rejectedScope.locator('input[name="scope"][value="single"]').check();
  const migrationCode = api.clip();
  await rejectedScope.fill('#code', migrationCode);
  await rejectedScope.locator('form button').click();
  await rejectedScope.waitForFunction(() => /整个项目/.test(document.querySelector('#status').textContent), undefined, { timeout: 5000 });
  assert.equal(await rejectedScope.locator('input[name="scope"][value="single"]').isChecked(), true,
    'single-file selection must not silently become a project migration');
  assert.deepEqual(await readFile(oldRecord), oldBytes, 'rejecting a disallowed scope must preserve the old mapping');
  await rejectedScope.locator('input[name="scope"][value="project"]').check();
  await rejectedScope.fill('#code', migrationCode);
  await rejectedScope.locator('form button').click();
  await until(() => /已检查|尚未配对/.test(api.model()?.state), () => [messages, api.errors].flat().join());
  assert.equal(await rejectedScope.locator('input[name="scope"][value="project"]').isChecked(), true);
  const cancelled = rejectedScope;
  assert.deepEqual(await readFile(oldRecord), oldBytes, 'cancelling file selection must preserve old mapping');
  api.pairing((data) => ({ pairs: data.pairs, excluded: data.excluded }));
  await api.run('Manage');
  assert.deepEqual(api.errors, []);
  await assert.rejects(readFile(oldRecord), { code: 'ENOENT' });
  assert.equal(await readFile(join(otherRoot, 'main.tex'), 'utf8'), 'other local\n');
  assert.equal(await readFile(a, 'utf8'), oldContent);

  // Exercise the actual packaged review webview in a separate isolated
  // Chromium process, while the packaged Chrome extension remains connected
  // to the original offline editor tab. This selects distinct source lines,
  // rather than constructing or submitting a merged string in the host.
  const beforeMerge = await tab.evaluate(() => window.fixture.model.getSnapshot());
  assert.ok(beforeMerge.includes('标题') && beforeMerge.includes('尾行'));
  const localMerge = beforeMerge.replace('标题', '本地标题');
  const remoteMerge = beforeMerge.replace('尾行', '网页尾行');
  const expectedMerge = localMerge.replace('尾行', '网页尾行');
  await writeFile(join(otherRoot, 'main.tex'), localMerge);
  await tab.evaluate(() => {
    const view = window.fixture.model.cm6.view;
    const text = view.state.doc.toString(), from = text.lastIndexOf('尾行');
    view.dispatch({ changes: { from, to: from + '尾行'.length, insert: '网页尾行' } });
  });
  await until(() => remote === remoteMerge, () => 'fixture did not save the remote edit');
  await api.run('Check');
  assert.match(api.model().project.rows[0].status, /首次|冲突|待/);
  api.direction(() => 'merge');
  await api.run('Review', 'main.tex');
  const mergeReview = api.heldReview();
  assert.ok(mergeReview, 'selecting merge must open the packaged review panel');
  const reviewBrowser = await chromium.launch({
    ...(process.env.SYNC_TEST_BROWSER ? { executablePath: process.env.SYNC_TEST_BROWSER } : { channel: 'chromium' }),
    headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain', '--password-store=basic'],
  });
  try {
    const reviewPage = await reviewBrowser.newPage();
    const reviewErrors = [];
    reviewPage.on('pageerror', (error) => reviewErrors.push(error.message));
    await reviewPage.exposeFunction('__sendReview', (message) => mergeReview.receive(message));
    const reviewHtml = mergeReview.html
      .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
      .replace(/<script nonce="[^"]*" src="[^"]*"><\/script>/, '');
    await reviewPage.setContent(reviewHtml);
    await reviewPage.evaluate(() => {
      window.acquireVsCodeApi = () => ({ postMessage: (message) => void window.__sendReview(message), setState() {} });
    });
    mergeReview.dispatch = (message) => reviewPage.evaluate(
      (data) => window.dispatchEvent(new MessageEvent('message', { data })), message,
    );
    await reviewPage.addScriptTag({ content: Buffer.from(vsix['extension/dist/review.js']).toString() });
    await reviewPage.waitForSelector('.pending');
    assert.equal(await reviewPage.locator('.pending').count(), 2, 'two separated lines need independent decisions');
    await reviewPage.locator('.pending').first().getByRole('button', { name: '取本地', exact: true }).click();
    await reviewPage.locator('.pending').first().getByRole('button', { name: '取网页', exact: true }).click();
    assert.equal(await reviewPage.locator('#result').textContent(), expectedMerge);
    await reviewPage.getByRole('button', { name: '应用到两端', exact: true }).click();
    await until(async () => remote === expectedMerge && await readFile(join(otherRoot, 'main.tex'), 'utf8') === expectedMerge,
      () => 'merged result was not verified on both sides: ' + api.errors.join(' · '));
    assert.equal(await tab.evaluate(() => window.fixture.model.getSnapshot()), expectedMerge);
    assert.deepEqual(reviewErrors, []);
  } finally {
    await reviewBrowser.close();
  }

  // A stalled write must be recoverable while offline. Cancelling restart
  // preserves the uncertain receipt. Confirming it archives that receipt and
  // the binding, while all source files and existing backups remain intact.
  api.pick((items) => items.find((item) => item.mode === 'auto'));
  await api.run('Mode');
  await writeFile(join(otherRoot, 'main.tex'), '% restart local\n' + expectedMerge);
  mode = 'freeze';
  await api.run('Sync');
  assert.match(api.errors.pop(), /网页已写入.*待核验/);
  const otherKey = hash((await realpath(otherRoot)).normalize('NFC').toLowerCase());
  const otherBase = join(home, 'browser', otherKey);
  const configPath = join(otherBase, 'project-' + hash(JSON.stringify([origin, '1'.repeat(24)])), 'files.json');
  const pendingPath = join(otherBase, 'pending.json');
  const pendingBytes = await readFile(pendingPath);
  const configBytes = await readFile(configPath);
  const localAtReset = await readFile(join(otherRoot, 'main.tex'), 'utf8');
  const siteAtReset = remote;
  const updatesAtReset = await log();
  const siteDir = origin === configuredOrigin ? otherBase : join(otherBase, 'site-' + hash(origin));
  const backupNames = (await readdir(siteDir)).filter((name) => /^\d{13}-.*\.json$/.test(name));
  assert.ok(backupNames.length > 0, 'uncertain operation retains a pre-write backup');
  const backupBytes = await Promise.all(backupNames.map((name) => readFile(join(siteDir, name))));
  await cancelled.close();
  await until(() => !api.model()?.connected, () => 'offline restart did not disconnect');
  api.pick(undefined);
  api.accept(false);
  await api.runRaw('restart');
  assert.match(api.warnings.at(-1).message, /解除绑定并重新开始/);
  assert.match(api.warnings.at(-1).opt.detail, /待核验/);
  assert.match(api.warnings.at(-1).opt.detail, /main\.tex/);
  assert.deepEqual(await readFile(configPath), configBytes, 'cancelled restart preserves the mapping');
  assert.deepEqual(await readFile(pendingPath), pendingBytes, 'cancelled restart preserves the receipt');
  api.accept(true);
  await api.runRaw('restart');
  assert.deepEqual(api.errors, []);
  await assert.rejects(readFile(configPath), { code: 'ENOENT' });
  await assert.rejects(readFile(pendingPath), { code: 'ENOENT' });
  const pendingArchives = await readdir(join(otherBase, 'released-bindings'));
  const pendingArchiveBytes = await Promise.all(pendingArchives.map((name) => readFile(join(otherBase, 'released-bindings', name))));
  assert.ok(pendingArchiveBytes.some((data) => data.equals(pendingBytes)), 'the old receipt is archived verbatim');
  for (const [index, name] of backupNames.entries()) assert.deepEqual(await readFile(join(siteDir, name)), backupBytes[index]);
  assert.equal(await readFile(join(otherRoot, 'main.tex'), 'utf8'), localAtReset);
  assert.equal(remote, siteAtReset);
  assert.deepEqual(await log(), updatesAtReset, 'restart does not send another edit');

  // Restore the fixture's editor from the server, as a user refreshing the
  // original project would. Re-pairing must disregard the old common version.
  mode = 'save';
  await tab.evaluate(async (doc) => window.fixture.state.openDocWithId(doc), main);
  await tab.waitForFunction(() => !window.fixture.state.opening);
  api.pairing((data) => ({ pairs: data.pairs, excluded: data.excluded, types: data.types }));
  const restarted = await pair(true);
  assert.equal(api.model().project.mode, '仅检查');
  assert.match(api.model().project.rows[0].status, /首次/);
  assert.equal(await readFile(join(otherRoot, 'main.tex'), 'utf8'), localAtReset);
  assert.equal(remote, siteAtReset);
  api.direction(() => 'push');
  await api.run('Review', 'main.tex');
  assert.equal(remote, localAtReset, 'an explicitly reviewed push still works');
  assert.equal(await readFile(join(otherRoot, 'main.tex'), 'utf8'), localAtReset);
  await restarted.close();
  assert.deepEqual(messages, []);
});
}

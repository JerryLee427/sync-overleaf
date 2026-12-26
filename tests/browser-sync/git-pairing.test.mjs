import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import { createRequire } from 'node:module';
import * as childProcess from 'node:child_process';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { buildSync } = require('esbuild');
const noop = () => {};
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

// Run the production wizard and pairing host, with only the VS Code UI boundary
// simulated. No production function is replaced and no network is involved.
test('Git mapping opens the shared panel, preserves existing IDs and cancels without writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'overleaf-git-pair-'));
  try {
    await mkdir(join(root, 'chapters'));
    await writeFile(join(root, 'main.tex'), 'local main\n');
    await writeFile(join(root, 'chapters', 'intro.tex'), 'local intro\n');
    const inputs = [], confirmations = [], notices = [];
    let decide = () => undefined;
    const mock = {
      ViewColumn: { Active: 1 },
      Uri: { joinPath: (_, ...parts) => parts.join('/') },
      window: {
        showWarningMessage: async (message, options, action) => {
          confirmations.push([message, options, action]);
          return action;
        },
        createWebviewPanel: (type) => {
          assert.equal(type, 'overleafSync.pairing');
          let receive, onDispose, closed = false;
          const panel = {
            webview: {
              cspSource: 'test:',
              asWebviewUri: (uri) => uri,
              onDidReceiveMessage: (fn) => { receive = fn; return { dispose: noop }; },
              postMessage: async (message) => {
                if (message.kind === 'init') {
                  inputs.push(message.data);
                  const selected = decide(message.data);
                  setImmediate(() => receive(selected ? { kind: 'save', ...selected } : { kind: 'cancel' }));
                } else if (message.kind === 'notice') {
                  notices.push(message.message);
                  setImmediate(() => receive({ kind: 'cancel' }));
                }
                return true;
              },
              set html(_) { setImmediate(() => !closed && receive({ kind: 'ready' })); },
            },
            onDidDispose: (fn) => { onDispose = fn; },
            dispose: () => { if (!closed) { closed = true; onDispose?.(); } },
          };
          return panel;
        },
      },
    };
    const script = buildSync({
      entryPoints: ['vscode/src/wizard.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['vscode'],
      write: false,
    }).outputFiles[0].text;
    const mod = { exports: {} };
    compileFunction(script, ['require', 'module', 'exports'])(
      (name) => name === 'vscode' ? mock : require(name), mod, mod.exports,
    );
    const { chooseMappings } = mod.exports;
    const uri = { scheme: 'file', path: '/extension' };
    const snapshot = {
      head: 'a'.repeat(40), branch: 'main',
      files: new Map([['main.tex', {}], ['remote/intro.tex', {}], ['ignored.bib', {}]]),
    };
    assert.equal(await chooseMappings(uri, root, snapshot, [], 'project'), undefined);
    assert.deepEqual(inputs[0].pairs.map((p) => [p.local, p.path]), [['main.tex', 'main.tex']]);
    assert.equal(confirmations.length, 0);
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local main\n');
    decide = () => ({ pairs: [{ local: '../outside.tex', path: 'main.tex', documentId: 'main.tex' }], excluded: [] });
    assert.equal(await chooseMappings(uri, root, snapshot, [], 'project'), undefined);
    assert.match(notices.at(-1), /候选/);
    assert.equal(confirmations.length, 0, 'invalid mappings must never reach the confirmation');
    decide = (data) => ({
      pairs: [...data.pairs, { local: 'chapters/intro.tex', path: 'remote/intro.tex', documentId: 'remote/intro.tex' }],
      excluded: [],
    });
    const chosen = await chooseMappings(uri, root, snapshot, [], 'project');
    assert.deepEqual(chosen.pairs.map((p) => [p.local, p.cloud]), [
      ['main.tex', 'main.tex'], ['chapters/intro.tex', 'remote/intro.tex'],
    ]);
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0][1].detail, /只保存|不写入正文/);
    const old = chosen.pairs.map((p, i) => ({ ...p, base: 'base-' + i }));
    decide = (data) => ({ pairs: data.pairs, excluded: [] });
    const retained = await chooseMappings(uri, root, snapshot, old, 'project');
    assert.deepEqual(retained.pairs, old, 'unchanged Git relationships retain their IDs and baselines');
    assert.equal(await readFile(join(root, 'chapters', 'intro.tex'), 'utf8'), 'local intro\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Git first connection releases locks while pairing and rechecks competing bindings and remote HEAD', { timeout: 20000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'overleaf-git-connect-'));
  const bare = join(temp, 'remote.git'), collaborator = join(temp, 'collaborator');
  const root = join(temp, 'paper');
  const git = (cwd, ...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, stdio: 'pipe', env: fixtureEnv() });
  try {
    git(temp, 'init', '--bare', '-q', '-b', 'main', bare);
    git(temp, 'clone', '-q', bare, collaborator);
    await mkdir(root);
    await writeFile(join(root, 'main.tex'), 'local original\n');
    await writeFile(join(collaborator, 'main.tex'), 'remote original\n');
    git(collaborator, 'add', '--', 'main.tex');
    git(collaborator, 'commit', '-qm', 'initial');
    git(collaborator, 'push', '-q', 'origin', 'main');
    const id = '1234567890abcdef12345678';
    let pending, waiting, actionPrompts = 0, urlPrompts = 0, tamperSnapshot;
    const warnings = [], modeOptions = [];
    let warningChoice = (_message, _options, ...actions) => actions[0];
    const nextPanel = () => new Promise((resolve) => { waiting = resolve; });
    const vscode = {
      ViewColumn: { Active: 1 }, ProgressLocation: { Notification: 1 },
      Uri: { joinPath: (_, ...parts) => parts.join('/') },
      window: {
        showInputBox: async () => { urlPrompts++; return id; },
        showQuickPick: async (items) => {
          if (typeof items[0] === 'string') { actionPrompts++; return items[0]; }
          modeOptions.push(items.map((item) => item.key));
          return items.find((m) => m.key === 'preview');
        },
        showWarningMessage: async (message, options, ...actions) => {
          warnings.push({ message, detail: options?.detail, actions });
          return warningChoice(message, options, ...actions);
        },
        withProgress: async (options, fn) => {
          const result = await fn();
          if (options.title === '复核 Overleaf 项目' && tamperSnapshot) {
            const { home, head } = tamperSnapshot;
            tamperSnapshot = undefined;
            await writeFile(join(home, id, 'repo.git', 'FETCH_HEAD'), head + '\t\tbranch \'main\'\n');
          }
          return result;
        },
        createWebviewPanel: (type) => {
          assert.equal(type, 'overleafSync.pairing');
          let receive, onDispose, disposed = false;
          const panel = {
            webview: {
              cspSource: 'test:', asWebviewUri: (value) => value,
              onDidReceiveMessage: (fn) => { receive = fn; return { dispose: noop }; },
              postMessage: async (message) => {
                if (message.kind === 'init') { pending = { data: message.data, receive }; waiting(); }
                return true;
              },
              set html(_) { setImmediate(() => !disposed && receive({ kind: 'ready' })); },
            },
            onDidDispose: (fn) => { onDispose = fn; },
            dispose: () => { if (!disposed) { disposed = true; onDispose?.(); } },
          };
          return panel;
        },
      },
    };
    const script = buildSync({
      stdin: {
        contents: "export { connect } from './vscode/src/wizard'; export { Store, binding, browserDir, withLock, serialize } from './vscode/src/store'; export { listBindings } from './vscode/src/bindings'; export { ConfigStore } from './vscode/src/browser/mappings'; export { Engine } from './vscode/src/engine'; export { sha } from './vscode/src/local';",
        resolveDir: process.cwd(), sourcefile: 'git-connect-test.ts', loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false,
    }).outputFiles[0].text;
    const mod = { exports: {} };
    compileFunction(script, ['require', 'module', 'exports'])(
      (name) => {
        if (name === 'vscode') return vscode;
        if (name === 'node:child_process') return {
          ...childProcess,
          execFile: (command, args, options, callback) => {
            const redirected = args.map((arg) => arg === 'https://git@git.overleaf.com/' + id
              ? bare : arg === 'credential.helper=osxkeychain' ? 'credential.helper=' : arg);
            assert.ok(!redirected.includes('credential.helper=osxkeychain'));
            assert.ok(!redirected.some((arg) => /^(?:https?:|ssh:|git:)/i.test(arg)), 'unexpected remote');
            return childProcess.execFile(command, redirected, {
              ...options, env: {
                ...fixtureEnv(), LC_ALL: 'C',
                GIT_AUTHOR_NAME: 'Overleaf File Sync', GIT_COMMITTER_NAME: 'Overleaf File Sync',
                GIT_AUTHOR_EMAIL: 'sync@localhost', GIT_COMMITTER_EMAIL: 'sync@localhost',
              },
            }, callback);
          },
        };
        return require(name);
      }, mod, mod.exports,
    );
    const { connect, Store, binding, browserDir, withLock, serialize, listBindings, ConfigStore, Engine, sha } = mod.exports;
    const context = { extensionUri: { path: '/extension' }, secrets: { get: async () => undefined } };
    const start = (home, expected) => {
      const ready = nextPanel();
      const result = connect(context, home, root, expected).then((value) => ({ value }), (error) => ({ error }));
      return { ready, result };
    };
    const save = () => pending.receive({ kind: 'save', pairs: pending.data.pairs, excluded: [] });

    const homeA = join(temp, 'first');
    let attempt = start(homeA);
    await attempt.ready;
    const storeA = new Store(homeA, id);
    await storeA.withWorkspace(root, () => storeA.withLock(() => storeA.save(binding(id, root))));
    await save();
    assert.match((await attempt.result).error.message, /项目记录已变化/);
    assert.equal((await storeA.config()).pairs.length, 0);

    const homeB = join(temp, 'second');
    attempt = start(homeB);
    await attempt.ready;
    await writeFile(join(collaborator, 'main.tex'), 'remote changed while pairing\n');
    git(collaborator, 'add', '--', 'main.tex');
    git(collaborator, 'commit', '-qm', 'concurrent change');
    git(collaborator, 'push', '-q', 'origin', 'main');
    await save();
    assert.match((await attempt.result).error.message, /远端文件清单已变化/);
    assert.equal(await new Store(homeB, id).config(), undefined);

    const homeC = join(temp, 'third');
    attempt = start(homeC);
    await attempt.ready;
    await save();
    const result = await attempt.result;
    assert.ifError(result.error);
    assert.equal(result.value.pairs[0].local, 'main.tex');
    assert.equal((await new Store(homeC, id).config()).pairs[0].cloud, 'main.tex');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local original\n');

    const oldRoot = join(temp, 'old-paper');
    await mkdir(oldRoot);
    await writeFile(join(oldRoot, 'main.tex'), 'old local\n');
    const previous = binding(id, oldRoot);
    previous.pairs = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', local: 'main.tex', cloud: 'main.tex', base: 'old-base' }];
    previous.mode = 'auto';
    previous.paused = false;
    const homeD = join(temp, 'rebind');
    const storeD = new Store(homeD, id);
    await storeD.withLock(() => storeD.save(previous));

    // A browser pending record identifies the site and project to revisit.
    const browserPending = browserDir(homeD, oldRoot);
    const pendingProject = 'e'.repeat(24);
    await withLock(browserPending, () => writeFile(join(browserPending, 'pending.json'), serialize({
      site: 'https://latex.example.org', page: { projectId: pendingProject }, local: 'main.tex',
    })));
    const pendingError = await connect(context, homeD, root).then(() => undefined, (error) => error);
    assert.match(pendingError.message, /待核验|未决/);
    assert.match(pendingError.message, /第三方平台/);
    assert.ok(!pendingError.message.includes('https://latex.example.org'));
    assert.ok(pendingError.message.includes(pendingProject));
    assert.deepEqual(await storeD.config(), previous);
    await rm(join(browserPending, 'pending.json'));

    // Cancelling the new panel must keep an active old binding untouched.
    const selected = (await listBindings(homeD)).find((record) => record.kind === 'git' && record.projectId === id);
    const promptsBefore = [actionPrompts, urlPrompts];
    attempt = start(homeD, selected);
    await attempt.ready;
    assert.deepEqual([actionPrompts, urlPrompts], promptsBefore, 'selected binding skips action and project input');
    assert.deepEqual(await storeD.config(), previous);
    const dialog = warnings.findLast((w) => w.message.includes('换绑到当前'));
    assert.match(dialog.detail, /未暂停/);
    assert.ok(dialog.detail.includes(oldRoot) && dialog.detail.includes(root));
    assert.match(dialog.detail, /main\.tex/);
    await pending.receive({ kind: 'cancel' });
    assert.equal((await attempt.result).value, undefined);
    assert.deepEqual(await storeD.config(), previous);
    await storeD.withLock(() => storeD.save({ ...previous, paused: true }));
    const staleSelection = await connect(context, homeD, root, selected).then(() => undefined, (error) => error);
    assert.match(staleSelection.message, /绑定已变化/);
    assert.equal((await storeD.config()).paused, true);
    await storeD.withLock(() => storeD.save(previous));

    // A pending Git operation identifies the old directory and cannot be replaced.
    const held = { ...previous, pending: {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', time: Date.now(), head: 'a'.repeat(40),
      steps: [{ id: previous.pairs[0].id, local: 'main.tex', cloud: 'main.tex', beforeLocal: 'old',
        beforeRemote: 'remote', target: 'target' }], mode: 'auto', manual: false,
    } };
    await storeD.withLock(() => storeD.save(held));
    const heldError = await connect(context, homeD, root).then(() => undefined, (error) => error);
    assert.match(heldError.message, /未决/);
    assert.ok(heldError.message.includes(oldRoot));
    assert.deepEqual(await storeD.config(), held);
    await storeD.withLock(() => storeD.save(previous));

    // While the panel is open, an independent task may change the old binding.
    attempt = start(homeD, (await listBindings(homeD)).find((record) => record.kind === 'git' && record.projectId === id));
    await attempt.ready;
    await storeD.withLock(() => storeD.save({ ...previous, paused: true }));
    await save();
    assert.match((await attempt.result).error.message, /项目记录已变化/);
    assert.equal((await storeD.config()).paused, true);
    await storeD.withLock(() => storeD.save(previous));

    // Either workspace becoming pending while reviewing blocks a rebind.
    attempt = start(homeD);
    await attempt.ready;
    const pendingDir = browserDir(homeD, oldRoot);
    await withLock(pendingDir, () => writeFile(join(pendingDir, 'pending.json'), '{}'));
    await save();
    assert.match((await attempt.result).error.message, /待核验/);
    assert.deepEqual(await storeD.config(), previous);
    await rm(join(pendingDir, 'pending.json'));

    // A different local fetch between network review and the final lock cannot overwrite a binding.
    attempt = start(homeD);
    await attempt.ready;
    tamperSnapshot = { home: homeD, head: git(collaborator, 'rev-parse', 'HEAD~1').toString().trim() };
    await save();
    assert.match((await attempt.result).error.message, /快照已变化/);
    assert.deepEqual(await storeD.config(), previous);

    // The approved active binding can move directly, with preview as the default.
    const direct = (await listBindings(homeD)).find((record) => record.kind === 'git' && record.projectId === id);
    const directPrompts = [actionPrompts, urlPrompts];
    attempt = start(homeD, direct);
    await attempt.ready;
    assert.deepEqual([actionPrompts, urlPrompts], directPrompts);
    assert.deepEqual(await storeD.config(), previous);
    await save();
    const moved = await attempt.result;
    assert.ifError(moved.error);
    assert.equal(moved.value.root, root);
    assert.equal(moved.value.mode, 'preview');
    assert.equal(modeOptions.at(-1)[0], 'preview', 'moving an existing project defaults to check only');
    assert.equal((await storeD.config()).root, root);
    assert.equal(await readFile(join(oldRoot, 'main.tex'), 'utf8'), 'old local\n');
    assert.equal(await readFile(join(root, 'main.tex'), 'utf8'), 'local original\n');

    // Another active Git project already using the destination cannot be overridden.
    const homeE = join(temp, 'other-git');
    const other = new Store(homeE, 'abcdefabcdefabcdefabcdef');
    await other.withLock(() => other.save(binding(other.id, root)));
    const conflict = await connect(context, homeE, root).then(() => undefined, (error) => error);
    assert.match(conflict.message, /管理绑定/);
    assert.equal(await new Store(homeE, id).config(), undefined);

    // A paused binding in the same directory lets the user keep it paused or resume.
    const paused = { ...moved.value, paused: true };
    await storeD.withLock(() => storeD.save(paused));
    warningChoice = (message, _options, ...actions) => message.includes('已暂停') ? '保持暂停' : actions[0];
    assert.equal((await connect(context, homeD, root)).paused, true);
    assert.equal((await storeD.config()).paused, true);
    warningChoice = (message, _options, ...actions) => message.includes('已暂停') ? '恢复同步' : actions[0];
    const blockedRoot = join(temp, 'paused-browser-pending');
    await mkdir(blockedRoot);
    const blockedDir = browserDir(homeD, blockedRoot);
    await withLock(blockedDir, () => writeFile(join(blockedDir, 'pending.json'), serialize({
      site: 'https://www.overleaf.com', root: blockedRoot, local: 'main.tex',
      page: { projectId: id, path: 'main.tex' },
    })));
    const blockedResume = await connect(context, homeD, root).then(() => undefined, (error) => error);
    assert.match(blockedResume.message, /未决/);
    assert.equal((await storeD.config()).paused, true);
    await rm(join(blockedDir, 'pending.json'));
    assert.equal((await connect(context, homeD, root)).paused, false);
    assert.equal((await storeD.config()).paused, false);
    const ownPending = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', time: Date.now(), head: 'a'.repeat(40),
      steps: [{ id: moved.value.pairs[0].id, local: 'main.tex', cloud: 'main.tex', beforeLocal: 'old',
        beforeRemote: 'remote', target: 'target' }], mode: 'auto', manual: false,
    };
    await storeD.withLock(() => storeD.save({ ...moved.value, paused: true, pending: ownPending }));
    const resumeToRecover = await connect(context, homeD, root);
    assert.equal(resumeToRecover.paused, false);
    assert.deepEqual(resumeToRecover.pending, ownPending);

    // Saved browser pairs in the destination coexist with a Git rebind from another directory.
    warningChoice = (_message, _options, ...actions) => actions[0];
    await writeFile(join(root, 'chapters.tex'), 'local chapter\n');
    await writeFile(join(collaborator, 'chapters.tex'), 'remote chapter\n');
    git(collaborator, 'add', '--', 'chapters.tex');
    git(collaborator, 'commit', '-qm', 'add chapter');
    git(collaborator, 'push', '-q', 'origin', 'main');
    const homeF = join(temp, 'git-browser-coexist');
    const gitF = new Store(homeF, id);
    await gitF.withLock(() => gitF.save(previous));
    const browserF = new ConfigStore(homeF, root, id, 'https://www.overleaf.com');
    const browserPairs = [
      { local: 'main.tex', path: 'main.tex', documentId: '1'.repeat(24) },
      { local: 'chapters.tex', path: 'chapters.tex', documentId: '2'.repeat(24) },
    ];
    const savedBrowser = await browserF.save(undefined, browserPairs, [], 'preview');
    const choice = (await listBindings(homeF)).find((record) => record.kind === 'git' && record.projectId === id);
    attempt = start(homeF, choice);
    await attempt.ready;
    const coexistDialog = warnings.findLast((w) => w.message.includes('换绑到当前'));
    assert.match(coexistDialog.detail, /浏览器配对记录会保留/);
    assert.match(coexistDialog.detail, /2 对/);
    await save();
    const coexist = await attempt.result;
    assert.ifError(coexist.error);
    assert.equal(coexist.value.root, root);
    assert.deepEqual(await browserF.load(), savedBrowser);
    assert.equal(await readFile(join(root, 'chapters.tex'), 'utf8'), 'local chapter\n');

    // A pending receipt in a third directory blocks this project even without a saved browser mapping.
    const homeG = join(temp, 'third-directory-pending');
    const gitG = new Store(homeG, id);
    await gitG.withLock(() => gitG.save(previous));
    const thirdRoot = join(temp, 'third-paper');
    await mkdir(thirdRoot);
    const thirdDir = browserDir(homeG, thirdRoot);
    await withLock(thirdDir, () => writeFile(join(thirdDir, 'pending.json'), serialize({
      site: 'https://www.overleaf.com', root: thirdRoot, local: 'main.tex',
      page: { projectId: id, path: 'main.tex' },
    })));
    const thirdPending = await connect(context, homeG, root).then(() => undefined, (error) => error);
    assert.match(thirdPending.message, /未决/);
    assert.ok(thirdPending.message.includes(thirdRoot));
    assert.deepEqual(await gitG.config(), previous);

    // An active browser write for the same site/project blocks both Git sync and rebind.
    const homeH = join(temp, 'project-lock');
    const gitH = new Store(homeH, id);
    await gitH.withLock(() => gitH.save(previous));
    const guard = join(homeH, 'project-guard', sha(JSON.stringify(['https://www.overleaf.com', id])));
    let fetched = 0;
    const engine = new Engine(gitH, { fetch: async () => { fetched++; throw Error('must not fetch'); } }, undefined, oldRoot);
    await withLock(guard, async () => {
      await assert.rejects(engine.run(), /正在另一个任务或窗口中同步/);
      assert.equal(fetched, 0);
    });
    attempt = start(homeH);
    await attempt.ready;
    await withLock(guard, async () => {
      await save();
      assert.match((await attempt.result).error.message, /正在另一个任务或窗口中同步/);
    });
    assert.deepEqual(await gitH.config(), previous);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

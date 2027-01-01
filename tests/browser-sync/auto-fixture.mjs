import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from '@playwright/test';
import { browserSite } from '../../scripts/browser-site.mjs';
import { host } from './packaged-host.mjs';
import { assertConnectionTestPortsFree, isConnectionHealthCheck } from './port-fixture.mjs';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { buildSync } = require('esbuild');
const { unzipSync } = require('fflate');
const { version } = require('./package.json');
const extensionId = 'knfgfamcennaklfimocpikmclgjhnphe';
const sha = (text) => createHash('sha256').update(text).digest('hex');
function record(value) {
  const data = JSON.stringify(value);
  return JSON.stringify({ version: 1, data, hash: sha(data) });
}

export const origin = browserSite();
export const alternateOrigin = 'https://www.overleaf.com';
export const project = '1'.repeat(24);
export const wrongProject = '6'.repeat(24);
const main = '2'.repeat(24);
const chapter = '3'.repeat(24);
const browserPath = (site, id) => site + '/project/' + id + '?project';
const remoteMain = '标题 😀\n' + '正文\n'.repeat(2400) + '尾行\n';
const remoteChapter = '合作者修改第二章\n';
const baseChapter = '第二章原稿\n';
const localMain = '本地修改引言\n' + remoteMain;
const sameTitle = '<title>同名论文</title><div id="root"></div><script src="/offline-fixture.js"></script>';

export async function autoFixture(t) {
  await assertConnectionTestPortsFree();
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-auto-test-')));
  const root = join(dir, 'paper');
  const home = join(dir, 'vscode-data');
  const chromeDir = join(dir, 'extension');
  const profile = join(dir, 'chrome-profile');
  const messages = [], downloads = [], submissions = [];
  const hosts = new Set();
  let browser;
  t.after(async () => {
    for (const api of hosts) api.close();
    if (browser) await browser.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  await mkdir(chromeDir);
  const chromeZip = unzipSync(await readFile('dist/overleaf-sync-chrome-' + version + '.zip'));
  const manifest = JSON.parse(Buffer.from(chromeZip['manifest.json']).toString());
  assert.equal(manifest.version, version);
  assert.ok(manifest.host_permissions.includes(origin + '/*'), 'use the same example site when building and testing');
  for (const [name, data] of Object.entries(chromeZip)) {
    assert.match(name, /^[a-z][a-z0-9.-]*\.(?:js|json|html|css)$/);
    await writeFile(join(chromeDir, name), data);
  }
  const vscodeZip = unzipSync(await readFile('dist/overleaf-file-sync-' + version + '.vsix'));
  const script = Buffer.from(vscodeZip['extension/dist/extension.cjs']).toString();
  assert.equal(JSON.parse(Buffer.from(vscodeZip['extension/package.json']).toString()).version, version);
  const js = buildSync({
    entryPoints: ['tests/browser-sync/offline.jsx'],
    bundle: true, platform: 'browser', write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].text;

  // Seed the exact record format written by 0.8.2, without any connection
  // credential. The two verified bases make an accidental automatic sync
  // observable in *both* directions.
  const base = join(home, 'browser', sha(root.normalize('NFC').toLowerCase()));
  const projectDir = join(base, 'project-' + sha(JSON.stringify([origin, project])));
  const bindingFile = join(projectDir, 'files.json');
  const pendingFile = join(base, 'pending.json');
  const binding = {
    site: origin, projectId: project, root, revision: randomUUID(), mode: 'auto',
    pairs: [
      { local: 'introduction.tex', path: 'main.tex', documentId: main },
      { local: 'chapter.tex', path: 'sub/main.tex', documentId: chapter },
    ],
    excluded: ['notes.txt'],
    types: ['tex'],
  };
  const originalBinding = record(binding);
  await mkdir(projectDir, { recursive: true });
  await mkdir(root);
  await writeFile(bindingFile, originalBinding);
  await writeFile(join(root, 'introduction.tex'), localMain);
  await writeFile(join(root, 'chapter.tex'), baseChapter);
  await writeFile(join(root, 'notes.txt'), '我的本地笔记\n');
  for (const [i, pair] of binding.pairs.entries()) {
    const key = sha(JSON.stringify([origin, project, pair.documentId, pair.path, pair.local]));
    await writeFile(join(base, key + '.verified'), record({ key, hash: sha(i === 0 ? remoteMain : baseChapter), time: Date.now() }));
  }

  async function openBrowser() {
    assert.equal(browser, undefined, 'close the test browser before restarting it');
    browser = await chromium.launchPersistentContext(profile, {
      ...(process.env.SYNC_TEST_BROWSER ? { executablePath: process.env.SYNC_TEST_BROWSER } : { channel: 'chromium' }),
      headless: true,
      args: [
        '--disable-extensions-except=' + chromeDir, '--load-extension=' + chromeDir,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--use-mock-keychain', '--password-store=basic',
      ],
    });
    browser.setDefaultTimeout(12_000);
    const trackPage = (page) => page.on('pageerror', (error) => messages.push(error.message));
    browser.pages().forEach(trackPage);
    browser.on('page', trackPage);
    await browser.route('**/*', async (route) => {
      if (isConnectionHealthCheck(route.request())) return route.continue();
      const url = new URL(route.request().url());
      if (url.protocol === 'chrome-extension:') return route.continue();
      if (![origin, alternateOrigin].includes(url.origin)) return route.abort();
      if (url.pathname === '/offline-fixture.js')
        return route.fulfill({ contentType: 'text/javascript', body: js });
      if ([project, wrongProject].some((id) => url.pathname === '/project/' + id))
        return route.fulfill({ contentType: 'text/html', body: sameTitle });
      const evidence = /^\/project\/([^/]+)\/doc\/([^/]+)\/download$/.exec(url.pathname);
      if (!evidence || ![project, wrongProject].includes(evidence[1]) || ![main, chapter].includes(evidence[2]))
        return route.abort();
      assert.equal(route.request().method(), 'GET');
      const [, projectId, documentId] = evidence;
      downloads.push({ site: url.origin, projectId, documentId });
      return route.fulfill({
        contentType: 'text/plain; charset=utf-8',
        headers: { 'Content-Disposition': 'attachment; filename="main.tex"' },
        body: documentId === main ? remoteMain : remoteChapter,
      });
    });
    return browser;
  }

  async function serviceWorker() {
    return browser.serviceWorkers().find((worker) => worker.url().startsWith('chrome-extension://' + extensionId)) ??
      browser.waitForEvent('serviceworker', { predicate: (worker) => worker.url().startsWith('chrome-extension://' + extensionId) });
  }
  async function openProject(id = project, fragment = '', site = origin) {
    const tab = await browser.newPage();
    await tab.exposeFunction('openFixture', (documentId) => documentId === main ? remoteMain : remoteChapter);
    await tab.exposeFunction('submitToFixture', (text, documentId) => submissions.push({ text, documentId, id }));
    await tab.goto(browserPath(site, id) + (fragment ? '#' + fragment : ''));
    await tab.waitForFunction(() => !!window.fixture);
    return tab;
  }
  async function tabId(tab) {
    const worker = await serviceWorker();
    const url = tab.url();
    const entry = await worker.evaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === url)?.id;
    }, url);
    assert.ok(Number.isInteger(entry), 'a project tab must have a Chrome tab ID');
    return entry;
  }

  async function openHost(saved = {}, gitId) {
    const api = await host(root, home, script, gitId, saved);
    hosts.add(api);
    api.seedClipboard('用户原有剪贴板内容');
    api.pairing(() => assert.fail('existing file mappings must not trigger a new mapping prompt'));
    return api;
  }
  function closeHost(api) {
    api.close();
    hosts.delete(api);
  }
  function savedState(api) {
    return { workspaceState: api.workspaceState, secrets: api.secrets };
  }
  async function closeBrowser() {
    const current = browser;
    browser = undefined;
    await current.close();
  }
  async function assertUnchanged(tab) {
    assert.equal(await readFile(join(root, 'introduction.tex'), 'utf8'), localMain);
    assert.equal(await readFile(join(root, 'chapter.tex'), 'utf8'), baseChapter);
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), '我的本地笔记\n');
    if (tab && !tab.isClosed()) assert.equal(await tab.evaluate(() => window.fixture.model.getSnapshot()), remoteMain);
    assert.deepEqual(submissions.map(({ documentId }) => documentId), [], 'connection and check must not submit any edits to Chrome');
  }
  async function assertBinding() {
    assert.equal(await readFile(bindingFile, 'utf8'), originalBinding, 'keep saved file mappings and mode byte-for-byte');
  }
  async function writePending({ onlyBackup = false } = {}) {
    const job = {
      id: randomUUID(), time: Date.now(), root, site: origin, local: 'introduction.tex', raw: localMain,
      page: {
        projectId: project, documentId: main, path: 'main.tex', text: remoteMain,
        editorEpoch: randomUUID(), generation: 0, server: 'match', blocked: '',
      },
      direction: 'push', target: localMain,
    };
    const original = record(job);
    const backup = join(base, job.time + '-' + job.id + '.json');
    await writeFile(backup, original);
    if (!onlyBackup) await writeFile(pendingFile, original);
    return { backup, original };
  }
  async function writePausedGit() {
    const id = 'a'.repeat(24);
    const path = join(home, id, 'binding.json');
    const original = record({ version: 1, project: id, root, pairs: [], mode: 'preview', minutes: 5, paused: true });
    await mkdir(join(home, id));
    await writeFile(path, original);
    return { id, path, original };
  }
  return {
    messages, downloads, pendingFile, bindingFile,
    openBrowser, closeBrowser, openProject, serviceWorker, tabId,
    openHost, closeHost, savedState, assertUnchanged, assertBinding, writePending, writePausedGit,
    browser: () => browser,
  };
}

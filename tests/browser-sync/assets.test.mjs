import test, { beforeEach } from 'node:test';
import { assertConnectionTestPortsFree, isConnectionHealthCheck } from './port-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { browserSite } from '../../scripts/browser-site.mjs';
import { chooseConnection, confirmConnection, memoryTrust, openConnectionPage } from './connect-fixture.mjs';

beforeEach(assertConnectionTestPortsFree);

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { buildSync } = require('esbuild');
const { unzipSync } = require('fflate');
const version = require('./package.json').version;
const projectId = '1'.repeat(24);
const mainId = '2'.repeat(24);
const imageId = 'a'.repeat(24);
const folderId = 'b'.repeat(24);
const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x80, 0x0a]);
const hash = (data) => createHash('sha256').update(data).digest('hex');

async function until(fn, describe) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  assert.fail(describe());
}

// Exercise the shipped Chrome extension over the same authenticated loopback
// channel and browser adapter used by the VS Code host.  Every project request
// is answered by the in-memory fixture. No user account or network is used.
for (const origin of [browserSite(), 'https://www.overleaf.com']) {
  test('offline packaged browser transfers binary project files · ' + origin, { timeout: 90000 }, async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'overleaf-assets-'));
    const extension = join(tmp, 'chrome');
    await mkdir(extension);
    if (process.env.OVERLEAF_TEST_SOURCE) {
      const manifest = JSON.parse(await readFile('src/browser/manifest.json', 'utf8'));
      manifest.host_permissions = [browserSite() + '/*', 'https://www.overleaf.com/*'];
      manifest.content_scripts[0].matches = [browserSite() + '/project/*', 'https://www.overleaf.com/project/*'];
      await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
      for (const name of ['pair.css', 'pair.html']) await writeFile(join(extension, name), await readFile('src/browser/' + name));
      buildSync({ entryPoints: ['src/browser/launch.ts', 'src/browser/pair.ts', 'src/browser/editor.ts'],
        outdir: extension, bundle: true, platform: 'browser', target: 'chrome116',
        define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify(browserSite()) } });
    } else {
      const zip = unzipSync(await readFile('dist/overleaf-sync-chrome-' + version + '.zip'));
      for (const [name, data] of Object.entries(zip)) await writeFile(join(extension, name), data);
    }
    const output = buildSync({
      stdin: {
        contents: "export { listen } from './vscode/src/browser/transport.ts'; export { browserAssetRemote } from './vscode/src/browser/asset-remote.ts'; export { UncertainWrite } from './vscode/src/assets/types.ts';",
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, platform: 'node', format: 'cjs', write: false,
      define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify(browserSite()) },
    }).outputFiles[0].text;
    const module = { exports: {} };
    const { compileFunction } = await import('node:vm');
    compileFunction(output, ['module', 'exports', 'require'])(module, module.exports, require);
    let ready = false, disconnected = false;
    const link = await module.exports.listen(() => { ready = true; }, () => { disconnected = true; }, ['project'], {
      label: 'Fixture workspace', manual: true, targets: [{ site: origin, projectId }],
      store: memoryTrust(), trustKey: 'fixture-' + randomUUID(), confirm: async () => true,
    });
    t.after(() => link.dispose());
    const browser = await chromium.launchPersistentContext(join(tmp, 'profile'), {
      ...(process.env.SYNC_TEST_BROWSER ? { executablePath: process.env.SYNC_TEST_BROWSER } : { channel: 'chromium' }),
      headless: true,
      args: [
        '--disable-extensions-except=' + extension,
        '--load-extension=' + extension,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--use-mock-keychain', '--password-store=basic',
      ],
    });
    t.after(async () => {
      await browser.close();
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    });
    const tab = browser.pages()[0];
    const site = origin + '/project/' + projectId;
    const fixture = buildSync({
      entryPoints: ['tests/browser-sync/offline.jsx'], bundle: true, platform: 'browser', write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
    }).outputFiles[0].text;
    const files = new Map([[imageId, imageBytes]]);
    const requests = [];
    let uploadStatus = 200;
    let nextId = 12;
    const freshId = () => (nextId++).toString(16).padStart(24, '0');
    await tab.exposeFunction('openFixture', () => 'file\n');
    await tab.exposeFunction('submitToFixture', () => {});
    await browser.route('**/*', async (route) => {
      const request = route.request();
      if (isConnectionHealthCheck(request)) return route.continue();
      const url = request.url();
      const parsed = new URL(url);
      const isFreshRead = /^\?_overleaf_sync=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.search);
      if (url.startsWith('chrome-extension://')) return route.continue();
      if (url === site + '?project' || url === site) return route.fulfill({
        contentType: 'text/html',
        body: '<meta name="ol-csrfToken" content="offline-csrf"><div id="root"></div><script src="/fake.js"></script>',
      });
      if (url === origin + '/fake.js') return route.fulfill({ contentType: 'text/javascript', body: fixture });
      if (parsed.origin === origin && parsed.pathname === '/project/' + projectId + '/doc/' + mainId + '/download' &&
          (!parsed.search || isFreshRead) && request.method() === 'GET') {
        if (isFreshRead) assert.equal(request.headers()['cache-control'], 'no-cache');
        return route.fulfill({ contentType: 'text/plain', body: '标题 😀\n' + '正文\n'.repeat(2400) + '尾行\n' });
      }
      requests.push({ method: request.method(), url });
      const file = parsed.origin === origin && (!parsed.search || isFreshRead)
        ? new RegExp('^/project/' + projectId + '/file/([0-9a-f]{24})$').exec(parsed.pathname) : null;
      if (file && request.method() === 'GET') {
        if (isFreshRead) assert.equal(request.headers()['cache-control'], 'no-cache');
        const bytes = files.get(file[1]);
        return bytes ? route.fulfill({ contentType: 'application/octet-stream', body: bytes }) : route.fulfill({ status: 404 });
      }
      if (url === site + '/folder' && request.method() === 'POST') {
        assert.equal(request.headers()['x-csrf-token'], 'offline-csrf');
        const { parent_folder_id: parent, name } = request.postDataJSON();
        const id = freshId();
        const added = await tab.evaluate(({ parent, name, id }) => {
          function find(dir) { return dir._id === parent ? dir : dir.folders.map(find).find(Boolean); }
          const dir = find(window.tree);
          if (!dir) return false;
          dir.folders.push({ _id: id, name, docs: [], fileRefs: [], folders: [] });
          return true;
        }, { parent, name, id });
        assert.equal(added, true, 'folder creation must address an existing parent');
        return route.fulfill({ json: { folder: { _id: id } } });
      }
      if (url.startsWith(site + '/upload?folder_id=') && request.method() === 'POST') {
        assert.equal(request.headers()['x-csrf-token'], 'offline-csrf');
        if (uploadStatus !== 200) return route.fulfill({ status: uploadStatus, body: 'offline failure' });
        const folder = new URL(url).searchParams.get('folder_id');
        const form = await new Response(request.postDataBuffer(), { headers: { 'content-type': request.headers()['content-type'] } }).formData();
        const uploaded = form.get('qqfile');
        assert.ok(uploaded && uploaded.name, 'upload must contain the requested file');
        assert.equal(form.get('name'), uploaded.name, 'upload form must declare the same filename');
        const bytes = Buffer.from(await uploaded.arrayBuffer());
        const id = freshId();
        const digest = hash(bytes);
        const added = await tab.evaluate(({ folder, name, id, digest, length }) => {
          function find(dir) { return dir._id === folder ? dir : dir.folders.map(find).find(Boolean); }
          const dir = find(window.tree);
          if (!dir) return '';
          const prior = dir.fileRefs.find((item) => item.name === name);
          const fileId = prior?._id ?? id;
          dir.fileRefs = dir.fileRefs.filter((item) => item.name !== name);
          dir.fileRefs.push({ _id: fileId, name, hash: prior?.hash ?? digest, size: length });
          return fileId;
        }, { folder, name: uploaded.name, id, digest, length: bytes.length });
        assert.ok(added, 'upload must address an existing folder');
        files.set(added, bytes);
        return route.fulfill({ json: { success: true, entity_id: added } });
      }
      return route.abort();
    });
    await tab.goto(site + '?project');
    await tab.waitForFunction(() => !!window.fixture);
    await tab.evaluate(({ folder, image, digest }) => {
      window.tree.folders.push({ _id: folder, name: 'figures', docs: [],
        fileRefs: [{ _id: image, name: 'old.png', hash: digest }], folders: [] });
    }, { folder: folderId, image: imageId, digest: hash(imageBytes) });
    const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const pair = await openConnectionPage(browser, tabId);
    await chooseConnection(pair);
    await confirmConnection(pair);
    await until(() => ready, () => 'Project pairing failed: ' + disconnected);
    assert.throws(() => module.exports.browserAssetRemote({ ...link, scope: 'single' }, projectId), /整个浏览器项目/,
      'single-file authorization must not grant access to project attachments');
    const remote = module.exports.browserAssetRemote(link, projectId);
    const listing = await remote.list();
    const existing = listing.files.find((file) => file.path === 'figures/old.png');
    assert.ok(existing, 'project tree must include the binary file');
    assert.deepEqual(await remote.read(existing.path, existing.version), imageBytes);
    const networkBeforeLimit = requests.length;
    await assert.rejects(remote.write('figures/too-large.bin', Buffer.alloc(50 * 1024 * 1024 + 1), null), /50 MiB/);
    assert.equal(requests.length, networkBeforeLimit, 'oversized uploads must fail before sending data');
    const currentText = listing.files.find((file) => file.path === 'main.tex');
    const originalPage = await tab.evaluate(() => window.fixture.model.getSnapshot());
    assert.equal((await remote.read(currentText.path, currentText.version)).toString(), originalPage);
    await assert.rejects(remote.write('main.tex', Buffer.from('never overwrite the active editor'), currentText.version), /正在编辑/);
    assert.equal(await tab.evaluate(() => window.fixture.model.getSnapshot()), originalPage,
      'uploading an asset must not replace the active editor document');
    const pdf = Buffer.alloc(250 * 1024 + 7);
    for (let n = 0; n < pdf.length; n++) pdf[n] = n % 251;
    await remote.write('figures/papers/图表.pdf', pdf, null);
    const updated = await remote.list();
    const created = updated.files.find((file) => file.path === 'figures/papers/图表.pdf');
    assert.ok(created, 'the newly uploaded PDF must appear in the project tree');
    assert.deepEqual(await remote.read(created.path, created.version), pdf, 'multi-chunk binary data must survive upload and download');
    const postCount = () => requests.filter((r) => r.method === 'POST').length;
    const beforeConflict = postCount();
    await assert.rejects(remote.write(existing.path, Buffer.from('wrong version'), 'stale-version'));
    assert.equal(postCount(), beforeConflict, 'a stale version must never upload');
    const changedDuringUpload = {
      get connected() { return link.connected; }, get scope() { return link.scope; },
      request: async (request) => {
        const result = await link.request(request);
        if (request.kind === 'asset-start' && request.path === existing.path)
          files.set(imageId, Buffer.from('other collaborator modified the file'));
        return result;
      },
    };
    const interrupted = module.exports.browserAssetRemote(changedDuringUpload, projectId);
    await assert.rejects(interrupted.write(existing.path, Buffer.from('unsafe overwrite'), existing.version));
    assert.equal(postCount(), beforeConflict, 'changes after planning and before commit must prevent upload');
    files.set(imageId, imageBytes);
    await remote.write(existing.path, Buffer.from([0, 255, 5]), existing.version);
    const afterReplace = await remote.list();
    const replaced = afterReplace.files.find((file) => file.path === existing.path);
    assert.equal(replaced.version, existing.version, 'the fixture must preserve file identity and cached tree metadata');
    assert.deepEqual(await remote.read(replaced.path, replaced.version), Buffer.from([0, 255, 5]));
    const imageReads = requests.filter((request) => new URL(request.url).pathname.endsWith('/file/' + imageId));
    const uniqueQueries = new Set(imageReads.map((request) => new URL(request.url).search));
    assert.ok(imageReads.length > 1 && uniqueQueries.size === imageReads.length,
      'each read of the same file ID must use a fresh cache-busting query');
    await remote.write('figures/empty.bin', Buffer.alloc(0), null);
    const empty = (await remote.list()).files.find((file) => file.path === 'figures/empty.bin');
    assert.deepEqual(await remote.read(empty.path, empty.version), Buffer.alloc(0), 'an empty regular file must remain empty');
    uploadStatus = 403;
    let beforeFailure = postCount();
    await assert.rejects(remote.write('figures/denied.png', imageBytes, null), (error) =>
      !(error instanceof module.exports.UncertainWrite) && /403/.test(error.message), 'a 403 must report a definite failure');
    assert.equal(postCount(), beforeFailure + 1, 'a rejected upload must not be replayed automatically');
    uploadStatus = 503;
    beforeFailure = postCount();
    await assert.rejects(remote.write('figures/unknown.png', imageBytes, null), module.exports.UncertainWrite,
      'a 503 after dispatch must remain uncertain');
    assert.equal(postCount(), beforeFailure + 1, 'an uncertain upload must not be replayed automatically');
    await tab.evaluate(() => { delete window.tree.fileRefs; });
    await assert.rejects(remote.list(), /目录|读取|清单/,
      'a partially loaded file tree must never be treated as an empty project');
    assert.ok(requests.every((item) => item.url.startsWith(site + '/')));
  });
}

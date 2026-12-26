// Offline pairing UI and host-boundary checks. Run from vscode/.
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const data = {
  source: '第三方平台', project: '测试项目',
  locals: ['main.tex', 'chapters/method.tex', 'notes/old.tex', 'other/results.tex', 'disabled/results.tex', 'extras/new.tex'],
  files: [
    { path: 'main.tex', documentId: 'a'.repeat(24) },
    { path: 'chapters/method.tex', documentId: 'b'.repeat(24) },
    { path: 'reports/results.tex', documentId: 'c'.repeat(24) },
    { path: 'unmatched.tex', documentId: 'd'.repeat(24) },
    { path: 'old/results.tex', documentId: 'f'.repeat(24) },
    { path: 'new.tex', documentId: '0'.repeat(24) },
  ],
  pairs: [
    { local: 'main.tex', path: 'main.tex', documentId: 'a'.repeat(24) },
    { local: 'gone.tex', path: 'removed.tex', documentId: 'e'.repeat(24) },
  ],
  excluded: ['notes/old.tex', 'disabled/results.tex'], filtered: 2, allowEmpty: true, canExclude: true,
};
const result = await build({
  entryPoints: ['src/pairing.ts'], bundle: true, write: false, platform: 'node', format: 'cjs',
  plugins: [{
    name: 'vscode-stub',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports={}', loader: 'js' }));
    },
  }],
});
const module = { exports: {} };
new Function('module', 'exports', 'require', result.outputFiles[0].text)(
  module, module.exports, createRequire(import.meta.url),
);
const { validatePairing } = module.exports;
assert.deepEqual(validatePairing(data, { pairs: data.pairs, excluded: data.excluded }).pairs, data.pairs);
assert.throws(() => validatePairing(data, { pairs: [{ local: '../secret.tex', ...data.files[0] }], excluded: [] }));
assert.throws(() => validatePairing(data, { pairs: [{ local: 'main.tex', path: 'main.tex', documentId: 'wrong' }], excluded: [] }));
assert.throws(() => validatePairing(data, { pairs: [data.pairs[0], { local: 'chapters/method.tex', ...data.files[0] }], excluded: [] }));
assert.throws(() => validatePairing(data, { pairs: data.pairs, excluded: ['main.tex'] }));
assert.throws(() => validatePairing({ ...data, allowEmpty: false }, { pairs: [], excluded: [] }));
assert.throws(() => validatePairing({ ...data, canExclude: false }, { pairs: [], excluded: ['main.tex'] }));

const out = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'overleaf-pairing-'));
console.log(out);
const source = readFileSync('src/pairing.ts', 'utf8');
const body = source.match(/export const pairingBody = `([\s\S]*?)`;/)?.[1];
assert.ok(body);
const css = readFileSync('assets/ui.css', 'utf8') + readFileSync('assets/pairing.css', 'utf8');
const js = readFileSync('assets/pairing.js', 'utf8');
const browser = await chromium.launch({ headless: true, ...(process.env.SYNC_TEST_BROWSER
  ? { executablePath: process.env.SYNC_TEST_BROWSER } : { channel: 'chromium' }),
  args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain', '--password-store=basic'] });
const context = await browser.newContext({ offline: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
try {
  for (const [name, width, dark] of [['light', 1100, false], ['dark', 1100, true], ['narrow', 420, false], ['small', 320, true]]) {
    await page.goto('about:blank');
    await page.setViewportSize({ width, height: 850 });
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>
      body{--vscode-font-size:13px;--vscode-font-family:system-ui;--vscode-foreground:#273342;--vscode-editor-background:#fff;--vscode-panel-border:#dce4ed}
      body.vscode-dark{--vscode-foreground:#e1e5eb;--vscode-editor-background:#1f1f1f;--vscode-panel-border:#494c50;--vscode-descriptionForeground:#adb7c4;--vscode-textLink-foreground:#90c5ff}
      ${css}</style><body class="${dark ? 'vscode-dark' : ''}">${body}</body>`);
    await page.evaluate(() => {
      window.events = [];
      window.acquireVsCodeApi = () => ({ postMessage: (message) => window.events.push(message) });
    });
    await page.addScriptTag({ content: js });
    await page.evaluate((d) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'init', data: d } })), data);
    assert.deepEqual(errors, []);
    await page.locator('#pairs .pair-row').first().waitFor();
    assert.equal(await page.locator('#pairs .pair-row').count(), 2);
    assert.equal(await page.locator('#pairs .invalid').count(), 1);
    assert.equal(await page.locator('.pair-head').isVisible(), true);
    assert.equal(await page.locator('#pairs .file-id').first().getAttribute('title'), data.files[0].documentId);
    assert.equal(await page.locator('#pairs .file-id').first().getAttribute('tabindex'), '0');
    assert.equal(await page.locator('#locals .candidate').count(), 3);
    assert.equal(await page.locator('#remotes .candidate').count(), 5);
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll('body, main, .frame, .pair-row, .column')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className || e.tagName),
    );
    assert.deepEqual(overflow, []);
    await page.screenshot({ path: join(out, name + '.png'), fullPage: false });
  }
  await page.locator('#name').click();
  assert.equal(await page.locator('#pairs .pair-row').count(), 4);
  assert.equal(await page.locator('#pairs').getByText('results.tex').count(), 0);
  assert.equal(await page.locator('#excluded .excluded-row').count(), 2);
  await page.locator('#excluded button').first().click();
  await page.locator('#excluded button').first().click();
  assert.equal(await page.locator('#excluded-section').isHidden(), true);
  await page.locator('#clear').click();
  assert.equal(await page.locator('#pairs .pair-row').count(), 0);
  await page.locator('#locals .candidate-button').first().click();
  assert.equal(await page.locator('#save').isDisabled(), true);
  await page.locator('#remotes .candidate-button').last().click();
  await page.locator('#link').click();
  assert.equal(await page.locator('#pairs .pair-row').count(), 1);
  await page.locator('#save').click();
  const events = await page.evaluate(() => window.events);
  assert.equal(events[0].kind, 'ready');
  assert.equal(events.at(-1).kind, 'save');
  assert.equal(events.at(-1).pairs.length, 1);
  assert.deepEqual(validatePairing(data, events.at(-1)).pairs, events.at(-1).pairs);
  await page.locator('#cancel').click();
  assert.equal((await page.evaluate(() => window.events)).at(-1).kind, 'cancel');
  const typed = {
    ...data,
    locals: ['main.tex', 'references.bib', 'README.md', 'notes.txt', 'paper.cls'],
    files: ['main.tex', 'references.bib', 'README.md', 'notes.txt', 'paper.cls']
      .map((path, i) => ({ path, documentId: String(i + 1).repeat(24) })),
    pairs: [{ local: 'references.bib', path: 'references.bib', documentId: '2'.repeat(24) }],
    excluded: [], types: ['tex', 'bib', 'md', 'txt', 'cls'],
  };
  await page.evaluate((d) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'init', data: d } })), typed);
  assert.equal(await page.locator('#types input:checked').count(), 5);
  await page.locator('#types input[value=bib]').uncheck();
  assert.match(await page.locator('#pairs').innerText(), /已暂停/);
  assert.equal(await page.locator('#pairs .pair-row').count(), 1, 'disabling retains saved pair');
  await page.locator('#save').click();
  const disabled = (await page.evaluate(() => window.events)).at(-1);
  assert.deepEqual(disabled.types, ['tex', 'md', 'txt', 'cls']);
  assert.equal(disabled.pairs.length, 1);
  await page.locator('#types input[value=bib]').check();
  assert.doesNotMatch(await page.locator('#pairs').innerText(), /已暂停/);
  await page.locator('#path').click();
  assert.equal(await page.locator('#pairs .pair-row').count(), 5);
  await page.locator('#typesTex').click();
  assert.equal(await page.locator('#types input:checked').count(), 1);
  await page.locator('#typesAll').click();
  assert.equal(await page.locator('#types input:checked').count(), 5);
  assert.deepEqual(errors, []);
  console.log('配对安全校验、主题布局、推荐、排除恢复、手动配对和消息路由通过。');
} finally {
  await browser.close();
}

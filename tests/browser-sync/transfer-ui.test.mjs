import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { unzipSync } = require('fflate');
const { buildSync } = require('esbuild');
const version = require('./package.json').version;

test('packaged transfer page displays both directions, protected items and outcomes at narrow widths', { timeout: 30000 }, async (t) => {
  const zip = process.env.OVERLEAF_TEST_SOURCE ? undefined : unzipSync(await readFile('dist/overleaf-file-sync-' + version + '.vsix'));
  const script = zip ? Buffer.from(zip['extension/dist/transfer.js']).toString() : buildSync({
    entryPoints: ['vscode/assets/transfer.js'], bundle: true, write: false, platform: 'browser', format: 'iife',
  }).outputFiles[0].text;
  const css = zip ? Buffer.from(zip['extension/assets/ui.css']).toString() + Buffer.from(zip['extension/assets/transfer.css']).toString()
    : await readFile('vscode/assets/ui.css', 'utf8') + await readFile('vscode/assets/transfer.css', 'utf8');
  const host = await readFile('vscode/src/assets/panel.ts', 'utf8');
  const body = /export const transferBody = `([\s\S]*?)`;/.exec(host)?.[1];
  assert.ok(body, 'transfer page body must be available for the offline fixture');
  const browser = await chromium.launch({ channel: 'chromium', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain', '--password-store=basic'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const state = {
    project: '1'.repeat(24), site: 'https://www.overleaf.com', connection: '浏览器', root: '/tmp/test',
    direction: 'upload', listing: { files: [{ path: 'fig/图.png', size: 1024 }, { path: 'main.tex', size: 30 }], folders: ['', 'fig'] },
    sourceLabel: '文件 · 2 项', sourceMode: 'files', targetLabel: 'fig', remoteTarget: 'fig', localTarget: '',
    notice: '', busy: false, backup: false,
    uncertain: [{ id: 'pending-1', direction: 'upload', local: '/tmp/source/old.pdf', remote: 'fig/old.pdf', time: 1700000000000 }],
    plan: { id: 'plan', direction: 'upload', target: 'fig', warnings: [], items: [
      { id: '1', source: '/tmp/source/图.png', target: 'fig/图.png', size: 1024, selected: true, action: 'skip', status: 'conflict', conflict: 'existing' },
      { id: '2', source: '/tmp/source/main.tex', target: 'main.tex', size: 30, selected: false, action: 'skip', status: 'protected' },
      { id: '3', source: '/tmp/source/out.pdf', target: 'fig/out.pdf', size: 30, selected: true, action: 'transfer', status: 'pending' },
    ] },
  };
  for (const theme of ['light', 'dark']) for (const width of [320, 560, 900]) {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>.vscode-dark{--vscode-editor-background:#191a1d;--vscode-foreground:#e6e7ea;--vscode-descriptionForeground:#b2b8c3;--vscode-panel-border:#45474d;--vscode-input-background:#2b2d31;--vscode-input-foreground:#e6e7ea}${css}</style><body class="vscode-${theme}">${body}</body>`);
    await page.evaluate(() => { window.sent = []; window.acquireVsCodeApi = () => ({ postMessage: (message) => window.sent.push(message) }); });
    await page.addScriptTag({ content: script });
    await page.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'state', state: model } })), state);
    assert.equal(await page.locator('h1').innerText(), '文件传输');
    assert.equal(await page.locator('#upload').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#backup').isChecked(), false);
    assert.equal(await page.locator('#chooseFiles').innerText(), '继续添加文件');
    await page.locator('#chooseFiles').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'chooseFiles' });
    await page.locator('#clearSource').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'clearSource' });
    assert.equal(await page.getByText('已配对，请通过文本同步处理').count(), 1);
    assert.equal(await page.getByRole('button', { name: '前往文本同步' }).count(), 1);
    assert.equal(await page.getByLabel('选择 /tmp/source/main.tex').isDisabled(), true);
    assert.equal(await page.getByLabel('目标文件名 /tmp/source/main.tex').isDisabled(), false,
      'a protected target may be renamed without changing the original source');
    assert.equal(await page.getByLabel('冲突处理 /tmp/source/图.png').inputValue(), '');
    assert.equal(await page.locator('#execute').isDisabled(), true, 'an unresolved conflict must block transfer');
    assert.equal(await page.locator('#duplicates').isVisible(), true);
    assert.match(await page.locator('#duplicatesCount').innerText(), /1/);
    await page.locator('#planSearch').fill('not-visible');
    assert.equal(await page.locator('#planItems .row').count(), 0);
    await page.locator('#skipDuplicates').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'batchDuplicates', action: 'skip' });
    await page.locator('#replaceDuplicates').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'batchDuplicates', action: 'replace' });
    await page.locator('#planSearch').fill('');
    await page.getByLabel('冲突处理 /tmp/source/图.png').selectOption('replace');
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'decide', id: '1', action: 'replace' });
    const duplicate = { ...state, plan: { ...state.plan, items: state.plan.items.map((item) =>
      item.id === '1' ? { ...item, conflict: 'batch', message: '所选文件的目标名称重复，请改名或跳过。' } : item) } };
    await page.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'state', state: model } })), duplicate);
    assert.equal(await page.locator('#duplicates').isVisible(), false,
      'duplicate sources must be resolved individually before any overwrite');
    assert.deepEqual(await page.getByLabel('冲突处理 /tmp/source/图.png').locator('option').allTextContents(), ['请选择', '跳过'],
      'two selected sources targeting the same path may not overwrite each other');
    await page.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'state', state: model } })), state);
    await page.locator('#backup').check();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'backup', value: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width} ${theme} overflows`);
    assert.equal(await page.locator('#uncertainSection').isVisible(), true);
    await page.getByRole('button', { name: '核验结果' }).click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'verify', id: 'pending-1' });
    const failed = { ...state, plan: { ...state.plan, items: state.plan.items.map((item) =>
      item.id === '3' ? { ...item, status: 'failed' } : item) } };
    await page.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'state', state: model } })), failed);
    await page.getByRole('button', { name: '重新检查' }).click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'retry', id: '3' },
      'retry must first ask the host for a new preview');
    await page.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'state', state: model } })), state);
    if (process.env.TRANSFER_UI_OUTPUT) {
      await mkdir(process.env.TRANSFER_UI_OUTPUT, { recursive: true });
      await page.screenshot({ path: join(process.env.TRANSFER_UI_OUTPUT, `transfer-${theme}-${width}.png`), fullPage: true });
    }
    await page.locator('#download').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'direction', value: 'download' });
    await page.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'state', state: { ...model, direction: 'download', plan: undefined } } })), state);
    assert.equal(await page.locator('#remoteSource').isVisible(), true);
    await page.locator('#remoteFiles input').first().check();
    await page.locator('#selectRemoteFiles').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'remoteFiles', paths: ['fig/图.png'] });
    await page.locator('#chooseTarget').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'chooseTarget' });
    await page.locator('#remoteSourceFolder').selectOption('fig');
    await page.locator('#selectRemoteFolder').click();
    assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { kind: 'remoteFolder', path: 'fig' });
  }
  assert.deepEqual(errors, []);
});

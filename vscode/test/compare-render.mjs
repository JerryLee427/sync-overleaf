import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from '@playwright/test';

const require = createRequire(new URL('../package.json', import.meta.url));
const { build } = require('esbuild');
const css = readFileSync('vscode/assets/ui.css', 'utf8') + readFileSync('vscode/assets/compare.css', 'utf8');
const source = readFileSync('vscode/src/compare.ts', 'utf8');
const body = source.match(/const body = `([\s\S]*?)`;/)?.[1];
assert.ok(body);
const code = (await build({ entryPoints: ['vscode/assets/compare.js'], bundle: true, write: false, platform: 'browser' })).outputFiles[0].text;
const output = mkdtempSync(join(tmpdir(), 'overleaf-compare-'));
const browser = await chromium.launch({ ...(process.env.SYNC_TEST_BROWSER
  ? { executablePath: process.env.SYNC_TEST_BROWSER } : { channel: 'chromium' }),
  headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain', '--password-store=basic'] });
async function assertAligned(page) {
  const [local, remote, push, pull] = await Promise.all(
    ['.column.local', '.column.remote', '#push', '#pull'].map((selector) => page.locator(selector).boundingBox()),
  );
  assert(local && remote && push && pull);
  assert(push.x >= local.x && push.x + push.width <= local.x + local.width);
  assert(pull.x >= remote.x && pull.x + pull.width <= remote.x + remote.width);
  assert(Math.abs(push.y - pull.y) < 1, '方向按钮应处于同一行');
  assert(push.x + push.width <= pull.x, '本地按钮应处于网页按钮左侧');
  const headerHeight = (await page.locator('.mast').boundingBox()).height;
  assert(headerHeight < 180, `比较页表头占用过高 ${headerHeight}px`);
}
try {
  for (const [width, theme] of [[1080, 'light'], [1080, 'dark'], [420, 'light']]) {
    const context = await browser.newContext({ viewport: { width, height: 680 }, offline: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent(`<!doctype html><style>body{--vscode-font-family:system-ui;--vscode-font-size:13px;--vscode-editor-background:#fff;--vscode-foreground:#242831;--vscode-descriptionForeground:#626b77;--vscode-widget-border:#d8dce3}.vscode-dark{--vscode-editor-background:#1f1f1f;--vscode-foreground:#eee;--vscode-descriptionForeground:#b2b8c3;--vscode-widget-border:#45474d}${css}</style><body class="vscode-${theme}">${body}</body>`);
    await page.evaluate(() => { window.messages = []; window.acquireVsCodeApi = () => ({postMessage: (message) => window.messages.push(message)}); });
    await page.addScriptTag({ content: code });
    assert.equal(await page.evaluate(() => window.messages[0].kind), 'ready');
    const data = { localPath: '论文/main.tex', remotePath: 'manuscript/main.tex', local: '\\section{引言}\n数字技术提高生产率。\n\n共同结论。', remote: '\\section{引言}\n数字技术提升生产率。\n新增一行。\n\n共同结论。', source: '网页服务器', status: '首次不同 · 请审阅', decide: true };
    await page.evaluate((value) => window.dispatchEvent(new MessageEvent('message', { data: {kind: 'init', data: value} })), data);
    assert.equal(await page.locator('#localPath').textContent(), data.localPath);
    assert.equal(await page.locator('#remotePath').textContent(), data.remotePath);
    assert.equal(await page.locator('#source').textContent(), data.source);
    assert.equal(await page.locator('.changed').count(), 2);
    assert((await page.locator('mark.inline-change').count()) >= 2);
    for (const [selector, expected] of [['.cell.local:not(.blank) code', data.local], ['.cell.remote:not(.blank) code', data.remote]]) {
      const actual = (await page.locator(selector).allTextContents()).join('\n');
      assert.equal(actual, expected);
    }
    const overflow = await page.evaluate(() => ({
      fits: document.documentElement.scrollWidth <= innerWidth,
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      overflowing: [...document.querySelectorAll('*')].filter((element) => element.getBoundingClientRect().right > innerWidth + 1)
        .map((element) => ({ tag: element.tagName, id: element.id, className: element.className, right: element.getBoundingClientRect().right })),
      scrollables: [...document.querySelectorAll('*')].filter((element) => element.scrollWidth > element.clientWidth + 1)
        .map((element) => ({ tag: element.tagName, id: element.id, className: element.className, width: element.clientWidth, scrollWidth: element.scrollWidth, overflow: getComputedStyle(element).overflowX })),
    }));
    assert.equal(overflow.fits, true, JSON.stringify(overflow));
    await assertAligned(page);
    await page.locator('#next').click();
    assert.match(await page.locator('#count').textContent(), /1 \/ 1/);
    if (theme === 'light') await page.screenshot({path: join(output, `compare-browser-${width}.png`)});
    await page.locator('#push').focus();
    await page.keyboard.press('Enter');
    await page.evaluate(() => document.querySelector('#pull').click());
    assert.deepEqual(await page.evaluate(() => window.messages.filter((m) => m.kind === 'decide')), [{kind: 'decide', decision: 'push'}]);
    assert.equal(await page.locator('#pull').isDisabled(), true);
    assert.deepEqual(errors, []);
    await context.close();
  }
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><style>${css}</style><body>${body}</body>`);
  await page.evaluate(() => { window.acquireVsCodeApi = () => ({postMessage: () => {}}); });
  await page.addScriptTag({ content: code });
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', {data:{kind:'init', data:{localPath:'a.tex',remotePath:'b.tex',source:'网页',status:'',local:'a\n'.repeat(13000),remote:'b\n'.repeat(13000)}}})));
  assert.match(await page.locator('#count').textContent(), /显示全文/);
  assert.equal((await page.locator('.fallback-file.local').textContent()).length, 26000);
  assert.equal((await page.locator('.fallback-file.remote').textContent()).length, 26000);
  assert.equal(await page.locator('#directions').isHidden(), true);
  const ack = await browser.newPage({ viewport: { width: 320, height: 600 } });
  await ack.setContent(`<!doctype html><style>${css}</style><body>${body}</body>`);
  await ack.evaluate(() => { window.messages = []; window.acquireVsCodeApi = () => ({postMessage: (message) => window.messages.push(message)}); });
  await ack.addScriptTag({ content: code });
  const ackStatus = '待核验 · 2026-12-26 17:59 · 本地 → 网页 · 本地与预期一致 · 网页与预期不同 · 请核对两端和写前备份';
  await ack.evaluate((status) => window.dispatchEvent(new MessageEvent('message', {data:{kind:'init',data:{localPath:'a.tex',remotePath:'b.tex',source:'网页',status,local:'a',remote:'b',acknowledge:true}}})), ackStatus);
  assert.equal(await ack.locator('#statusDetail').textContent(), ackStatus);
  assert.equal(await ack.locator('#statusDetail').isVisible(), true);
  const ackLayout = await ack.evaluate(() => {
    const status = document.querySelector('#statusDetail');
    const navigation = document.querySelector('.navigation');
    const title = document.querySelector('.title');
    return {
      complete: status.scrollHeight <= status.clientHeight && status.scrollWidth <= status.clientWidth,
      fits: document.documentElement.scrollWidth <= innerWidth,
      separate: title.getBoundingClientRect().right <= navigation.getBoundingClientRect().left,
      navigationVisible: navigation.getBoundingClientRect().right <= innerWidth,
      lineCount: Math.round(status.getBoundingClientRect().height / parseFloat(getComputedStyle(status).lineHeight)),
    };
  });
  assert.equal(ackLayout.complete, true, '待核验详情应完整显示');
  assert.equal(ackLayout.fits && ackLayout.separate && ackLayout.navigationVisible, true, '窄屏下不得挤压导航或产生横向溢出');
  assert(ackLayout.lineCount > 1, '窄屏详情应自动换行');
  assert.equal(await ack.locator('#push').isHidden(), true);
  assert.equal(await ack.locator('#pull').isHidden(), true);
  assert.equal(await ack.locator('#skip').textContent(), '已核对');
  await ack.locator('#cancel').click();
  assert.deepEqual(await ack.evaluate(() => window.messages.filter((m) => m.kind === 'decide')), [{kind:'decide', decision:'cancel'}]);
  assert.equal(await ack.locator('#selected').textContent(), '已取消核对。');
  const browserMerge = await browser.newPage();
  await browserMerge.setContent(`<!doctype html><style>${css}</style><body>${body}</body>`);
  await browserMerge.evaluate(() => { window.messages = []; window.acquireVsCodeApi = () => ({ postMessage: (message) => window.messages.push(message) }); });
  await browserMerge.addScriptTag({ content: code });
  await browserMerge.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'init', data: {
    localPath: 'a.bib', remotePath: 'a.bib', source: '网页', status: '首次不同', local: 'a', remote: 'b', decide: true, merge: true,
  } } })));
  assert.equal(await browserMerge.locator('#merge').isVisible(), true);
  assert.equal(await browserMerge.locator('#merge').textContent(), '逐行合并');
  await browserMerge.locator('#merge').click();
  assert.deepEqual(await browserMerge.evaluate(() => window.messages.filter((m) => m.kind === 'decide')), [{ kind: 'decide', decision: 'merge' }]);
  await browserMerge.close();
  const nav = await browser.newPage({ viewport: { width: 780, height: 450 } });
  await nav.setContent(`<!doctype html><style>${css}</style><body>${body}</body>`);
  await nav.evaluate(() => { window.acquireVsCodeApi = () => ({postMessage: () => {}}); });
  await nav.addScriptTag({ content: code });
  const oldLines = Array.from({ length: 120 }, (_, i) => `第${i}行`);
  const newLines = [...oldLines];
  oldLines[20] += ' ';
  newLines[70] += ' 不同';
  await nav.evaluate((d) => window.dispatchEvent(new MessageEvent('message', {data:{kind:'init', data:d}})), {localPath:'a.tex',remotePath:'b.tex',source:'网页',status:'',local:oldLines.join('\n'),remote:newLines.join('\n')+'\n'});
  assert((await nav.locator('mark.inline-change').allTextContents()).includes(' '));
  assert.equal(await nav.locator('.ending').count(), 2);
  await nav.locator('#next').click();
  await nav.waitForFunction(() => {
    const row = document.querySelector('.changed');
    return row.getBoundingClientRect().top >= document.querySelector('.mast').getBoundingClientRect().bottom;
  });
  assert.match(await nav.locator('#count').textContent(), /1 \/ 3/);
  await nav.locator('#next').click();
  await nav.waitForFunction(() => {
    const rows = document.querySelectorAll('.changed');
    return rows[1].getBoundingClientRect().top >= document.querySelector('.mast').getBoundingClientRect().bottom;
  });
  assert.match(await nav.locator('#count').textContent(), /2 \/ 3/);
  for (const width of [1080, 420]) {
  const direct = await browser.newPage({ viewport: { width, height: 450 } });
  await direct.setContent(`<!doctype html><style>${css}</style><body>${body}</body>`);
  await direct.evaluate(() => { window.messages = []; window.acquireVsCodeApi = () => ({postMessage: (message) => window.messages.push(message)}); });
  await direct.addScriptTag({ content: code });
  await direct.evaluate((d) => window.dispatchEvent(new MessageEvent('message', { data: { kind:'init', direct:true, data:d } })), {
    localPath:'a.tex', remotePath:'b.tex', source:'Overleaf Git', status:'冲突', decide:true,
    local:oldLines.join('\n'), remote:newLines.join('\n')+'\n',
    at: { local: {start: 71, count: 1}, remote: {start: 71, count: 1} },
  });
  assert.equal(await direct.locator('#merge').isVisible(), true);
  assert.match(await direct.locator('#count').textContent(), /2 \/ 3/);
  assert.equal(await direct.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await assertAligned(direct);
  await direct.waitForFunction(() => {
    const row = document.querySelectorAll('.changed')[1];
    const header = document.querySelector('.mast');
    const top = row.getBoundingClientRect().top;
    return top >= header.getBoundingClientRect().bottom && top < header.getBoundingClientRect().bottom + 40;
  });
  await direct.screenshot({path: join(output, `compare-git-${width}.png`)});
  await direct.locator('#push').click();
  assert.equal(await direct.locator('#pull').isDisabled(), true);
  assert.deepEqual(await direct.evaluate(() => window.messages.filter((m) => m.kind === 'decide')), [{kind:'decide',decision:'push'}]);
  await direct.evaluate(() => window.dispatchEvent(new MessageEvent('message', {data:{kind:'retry',message:'已取消，仍可选择版本。'}})));
  assert.equal(await direct.locator('#pull').isEnabled(), true);
  await direct.locator('#merge').click();
  assert.deepEqual(await direct.evaluate(() => window.messages.filter((m) => m.kind === 'decide')), [{kind:'decide',decision:'push'},{kind:'decide',decision:'merge'}]);
  await direct.close();
  }
  console.log('比较页真实渲染、方向按钮、差异导航和大文件降级通过。');
  console.log(output);
} finally {
  await browser.close();
}

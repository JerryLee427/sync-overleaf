import { chromium } from '@playwright/test';
import { readFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync } from 'fflate';
import { buildSync } from 'esbuild';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('../../', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'vscode/package.json'), 'utf8'));
const zip = process.env.OVERLEAF_TEST_SOURCE ? undefined
  : unzipSync(readFileSync(join(root, 'dist/overleaf-file-sync-' + version + '.vsix')));
const read = (path) => zip ? Buffer.from(zip['extension/' + path]).toString()
  : path === 'dist/sidebar.js'
    ? buildSync({ entryPoints: [join(root, 'vscode/assets/sidebar.js')], bundle: true, write: false,
        platform: 'browser', format: 'iife' }).outputFiles[0].text
    : readFileSync(join(root, 'vscode', path), 'utf8');
const output = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'overleaf-sync-ui-'));
console.log(output);
const style = read('assets/ui.css') + read('assets/sidebar.css');
const script = read('dist/sidebar.js');
const sample = (local, kind, status, path = local) => ({
  local,
  kind,
  status,
  path,
  documentId: '2'.repeat(24),
});
const ok = sample('methods.tex', 'equal', '已一致');
const changes = [
  ok,
  sample('appendix.tex', 'push', '本地已改 · 待推送'),
  sample('main.tex', 'conflict', '冲突 · 双方都已修改'),
  sample('results.tex', 'pull', '网页已改 · 待接收', 'data/findings.tex'),
];
const same = [sample('main.tex', 'equal', '已一致'), ok];
const git = (mixed) => ({
  kind: 'model',
  state: mixed ? '冲突 · 请审阅' : '已核验',
  warning: mixed ? 2 : 0,
  project: { name: 'Notes', mode: '自动双向', minutes: 5, last: '16:20', next: '16:25' },
  files: (mixed ? changes : same).map((r, id) => ({
    ...r,
    id: String(id),
    cloud: r.path,
    positions: r.kind === 'conflict' ? ['第 22 行', '本地 第 49–50 行 · 云端 第 49 行'] : [],
  })),
});
const project = (rows, mode = '自动双向', extra = {}) => ({
  kind: 'model',
  browser: {
    state: '已检查',
    detail: '',
    connected: true,
    project: {
      projectId: '1'.repeat(24),
      mode,
      rows,
      configured: true,
      checked: new Date(2026, 0, 1, 16, 20).valueOf(),
    },
    ...extra,
  },
});
const waiting = { kind: 'model', browser: { state: '等待 Chrome 配对', connected: false, project: {} } };
const single = {
  kind: 'model',
  browser: {
    state: '首次待对齐',
    connected: true,
    local: 'draft.tex',
    file: 'main.tex',
    canPush: true,
    canPull: true,
    remote: '测试项目',
    detail: '服务器回读与网页相同 · 16:20',
  },
};
const launch = await chromium.launch({
  channel: 'chromium',
  headless: true,
  args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain', '--password-store=basic'],
});
const context = await launch.newContext({ offline: true });
const page = await context.newPage(),
  errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const show = (frame, m) =>
  frame.evaluate((model) => window.dispatchEvent(new MessageEvent('message', { data: model })),
    { folder: { relative: 'manuscript' }, ...m });
const click = async (frame, selector, name, id) => {
  const b = frame.locator(selector).first();
  await b.focus();
  await b.press('Enter');
  const result = await frame.evaluate(() => window.last);
  assert.equal(result.name, name);
  assert.equal(result.id, id);
};
try {
  for (const width of [172, 276, 160, 136]) {
    await page.setViewportSize({ width: width * 2 + 1, height: 640 });
    await page.setContent(
      '<style>body{margin:0;display:flex;gap:1px;background:#949ba6}iframe{border:0;flex:1;min-width:0;height:100vh}</style><iframe name="git"></iframe><iframe name="platform"></iframe>',
    );
    const frames = ['git', 'platform'].map((name) => page.frame({ name }));
    for (const frame of frames) {
      await frame.setContent(`<!doctype html><meta charset=utf-8><style>
    body{--vscode-font-family:system-ui;--vscode-font-size:13px;--vscode-sideBar-background:#f7f8fb;--vscode-panel-border:#dce1e8}
    .vscode-dark{--vscode-foreground:#e6e7ea;--vscode-sideBar-background:#191a1d;--vscode-descriptionForeground:#b2b8c3;--vscode-textLink-foreground:#8ac4ff;--vscode-panel-border:#45474d}
    .vscode-high-contrast{--vscode-sideBar-background:#000;--vscode-foreground:#fff;--vscode-contrastBorder:#fff;--vscode-textLink-foreground:cyan;--vscode-descriptionForeground:#ddd}
    .vscode-high-contrast-light{--vscode-contrastBorder:black}
    ${style}</style><body><main id="app"></main></body>`);
      await frame.evaluate(() => {
        window.acquireVsCodeApi = () => ({ postMessage: (m) => (window.last = m) });
      });
      await frame.addScriptTag({ content: script });
      assert.equal(await frame.evaluate(() => innerWidth), width);
    }
    const [left, right] = frames;
    const long = project(
      ['甲', '乙'].map((x) =>
        sample(
          '章节和附录长目录/' + x + '/' + '复杂中文名称'.repeat(8) + '/main.tex',
          'first',
          '首次不同 · 请审阅',
          '章节/' + x + '/main.tex',
        ),
      ),
    );
    for (const theme of ['light', 'dark', 'high-contrast', 'high-contrast-light']) {
      for (const f of frames) await f.evaluate((t) => (document.body.className = 'vscode-' + t), theme);
      for (const [state, m] of [
        ['mixed', project(changes)],
        ['equal', project(same, '仅检查')],
        ['waiting', waiting],
        ['single', single],
        ['long', long],
        ['empty', project([])],
        ['fault', project(same, '自动双向', { state: '需重新检查', detail: '文件已切换，请重新检查。' })],
        ['disconnected', { kind: 'model', state: '浏览器已断开', issue: '请重新连接并检查差异。' }],
        ['folder-long', { ...project(same), folder: { relative: '特别长的目录/'.repeat(12) + 'manuscript' } }],
        ['folder-invalid', { ...project(same), folder: { relative: 'manuscript', invalid: true } }],
      ]) {
        await show(left, git(state === 'mixed'));
        await show(right, m);
        for (const f of frames) {
          const overflow = await f.evaluate(() =>
            [document.documentElement, ...document.querySelectorAll('main,button,article,header,section')]
              .filter((e) => e.scrollWidth > e.clientWidth + 1)
              .map((e) => e.className || e.tagName),
          );
          assert.deepEqual(overflow, [], [width, theme, state, overflow].join(' '));
          assert.equal(await f.locator('.syncFolderLabel').textContent(), '同步文件夹');
          assert(await f.locator('.syncFolderButton').getAttribute('title'));
        }
        if (state === 'folder-invalid') {
          assert.match(await right.locator('.syncFolderFailure').textContent(), /已暂停/);
          assert.match(await right.locator('.syncFolderButton').textContent(), /重新选择/);
          assert.equal(await right.getByRole('button', { name: '立即同步' }).count(), 0);
          assert.equal(await right.getByText('全部一致').count(), 0);
          assert.equal(await right.locator('header').count(), 0);
          assert.equal(await right.getByRole('button', { name: '备份管理' }).count(), 1);
        }
        if (state === 'disconnected') {
          const entries = right.locator('.welcome button.wide');
          assert.deepEqual(await entries.allTextContents(), [
            '浏览器连接项目',
            'Overleaf Git / ZIP',
          ]);
          assert(
            await entries.evaluateAll((buttons) =>
              buttons.length === 2 && buttons.every((b) => b.classList.contains('primary')) &&
                buttons[0].getBoundingClientRect().width === buttons[1].getBoundingClientRect().width &&
                buttons[0].getBoundingClientRect().height === buttons[1].getBoundingClientRect().height &&
                buttons[0].querySelector('svg') && buttons[1].querySelector('svg') &&
                buttons[0].title.includes('仅当前文件'),
            ),
            width + ' ' + theme + ' connection entries should have equal emphasis',
          );
          assert(
            await entries.evaluateAll((buttons) =>
              buttons.every(
                (b) =>
                  b.title &&
                  b.getAttribute('aria-label') === b.title &&
                  b.getBoundingClientRect().height <= 32,
              ),
            ),
            width + ' ' + theme + ' wrapped entry',
          );
        }
        if (state === 'empty') {
          assert.equal(await right.locator('.primary').textContent(), '选择文件配对');
          assert.equal(await right.locator('.inlineActions').count(), 0);
        }
        if (state === 'equal') assert.equal(await right.locator('.inlineActions').count(), 0);
        if (state === 'fault') assert.match(await right.locator('h2').innerText(), /需要重新检查/);
        if (width === 172 && state === 'mixed') {
          assert(
            await right
              .locator('article')
              .nth(1)
              .evaluate((e) => e.getBoundingClientRect().bottom <= 570),
          );
          assert.equal(await right.locator('.primary').count(), 1);
        }
        if ((width >= 172 && ['light', 'dark'].includes(theme)) || (state === 'long' && theme === 'light')) {
          await page.screenshot({ path: join(output, state + '-' + width + '-' + theme + '.png') });
        }
      }
    }
    await show(right, { kind: 'model' });
    await click(right, '.syncFolderButton', 'selectFolder');
    await click(right, '.bindings:text-is("管理绑定")', 'bindings');
    assert.equal(await right.getByRole('button', { name: '文件传输', exact: true }).count(), 0);
    for (const [i, cmd] of ['browserProject', 'connect'].entries()) {
      await click(right, '.welcome > button.wide:nth-of-type(' + (i + 1) + ')', cmd);
    }
    for (const m of ['仅检查', '仅接收', '自动双向']) {
      await show(right, project([], m));
      await click(right, '.primary', 'browserManage');
      await show(right, project(same, m));
      assert.equal(await right.getByText('批量处理').count(), 0);
    }
    await show(right, project(changes));
    await click(right, '.syncFolderButton', 'selectFolder');
    await click(right, '.bindings:text-is("文件传输")', 'transfer');
    await click(right, '.bindings:text-is("管理绑定")', 'bindings');
    assert.match(await right.locator('h2').innerText(), /1 个文件冲突/);
    assert.equal(await right.locator('.fileName').first().textContent(), 'main.tex');
    assert.equal(await right.locator('.remoteName').count(), 1);
    assert.equal(await right.locator('.times').getByText('16:20').count(), 1);
    await click(right, '.primary', 'browserSync');
    await click(right, '.mode', 'browserMode');
    await click(right, '.inlineActions button:first-child', 'browserCheck');
    await click(right, '.inlineActions button:last-child', 'browserBatch');
    await click(right, '.manage', 'browserManage');
    await click(right, '.settings', 'settings');
    await click(right, '.jump', 'browserReview', 'main.tex');
    await click(right, '.fileName', 'browserReview', 'main.tex');
    await click(right, '.moreActions', 'browserMore', 'main.tex');
    await show(right, project(changes, '自动双向', { busy: true, state: '正在同步 1 / 4' }));
    assert.equal(await right.locator('button:enabled').count(), 0);
    await show(right, project(changes));
    assert(
      await right
        .locator('.moreActions')
        .first()
        .evaluate((e) => e === document.activeElement),
    );
    await show(right, project(same, '仅检查'));
    await click(right, '.primary', 'browserCheck');
    await show(right, single);
    await click(right, '.syncFolderButton', 'selectFolder');
    await click(right, '.bindings:text-is("文件传输")', 'transfer');
    await click(right, '.bindings:text-is("管理绑定")', 'bindings');
    await click(right, '.direction', 'browserPull');
    await click(right, '.direction + .direction', 'browserPush');
    await show(right, waiting);
    assert.equal(await right.getByRole('button', { name: '文件传输', exact: true }).count(), 0);
    await click(right, '.syncFolderButton', 'selectFolder');
    await click(right, 'header button', 'browserDisconnect');
    await show(right, project([ok, sample('x.tex', 'hold', '待核验')]));
    assert.match(await right.locator('h2').innerText(), /待核验/);
    await show(right, long);
    const names = await right.locator('.fileName').allTextContents();
    assert.match(names[0], /甲.*main\.tex/);
    assert.match(names[1], /乙.*main\.tex/);
    await click(right, '.fileName', 'browserReview', long.browser.project.rows[0].local);
    await show(left, git(true));
    await click(left, '.syncFolderButton', 'selectFolder');
    await click(left, '.bindings:text-is("文件传输")', 'transfer');
    await click(left, '.bindings:text-is("管理绑定")', 'bindings');
    await click(left, '.jump', 'open', '2');
    assert.equal(await left.evaluate(() => window.last.index), 0);
    await show(right, { kind: 'model', folder: { relative: '', invalid: true } });
    assert.match(await right.locator('.syncFolderButton').textContent(), /工作区根目录/);
    await click(right, '.syncFolderButton', 'selectFolder');
    await click(right, '.bindings:text-is("备份管理")', 'backups');
    await right.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { kind: 'model' } })));
    assert.equal(await right.locator('.syncFolder').count(), 0);
    await page.goto('about:blank');
  }
  assert.deepEqual(errors, []);
  console.log('已通过四种宽度、四种主题、操作路由、状态优先级和键盘焦点检查。');
} finally {
  await launch.close();
}
if (!process.argv.includes('--sidebar-only')) {
  execFileSync(process.execPath, ['--test', 'tests/browser-sync/packaged.test.mjs'], {
    cwd: root,
    env: { ...process.env, OVERLEAF_SYNC_UI_OUTPUT: output },
    stdio: 'inherit',
  });
}

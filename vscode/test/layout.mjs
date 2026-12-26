// Offline render checks for both VS Code webviews. Run after npm run build.
import { chromium } from '@playwright/test';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const out = mkdtempSync(join(tmpdir(), 'overleaf-layout-'));
console.log(out);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true,
  args: ['--use-mock-keychain', '--password-store=basic'] });
const context = await browser.newContext({ offline: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const read = (file) => readFileSync(file, 'utf8');
const review = read('src/review.ts').match(/const reviewBody = `([\s\S]*?)`/)[1];
const shared = (n) => ({ local: n, remote: n, value: n, base: n, open: false });
const block = (local, remote) => ({ ...shared(local), remote, base: 'Original\n', open: true });
const data = {
  sidebar: {
    kind: 'model',
    project: { name: 'Notes', mode: '自动双向', minutes: 5, last: '16:20', next: '16:25' },
    state: '冲突 · 请审阅',
    warning: 2,
    files: [
      {
        local: 'main.tex',
        cloud: 'main.tex',
        status: '冲突 · 请审阅',
        positions: ['第 22 行', '本地 第 49–50 行 · 云端 第 49 行'],
      },
      { local: 'methods.tex', cloud: 'methods.tex', status: '已一致', positions: [] },
    ],
  },
  review: {
    kind: 'init',
    title: 'chapters/local  ↔  draft.tex  ↔  sections/web.tex',
    paths: { local: 'chapters/local  ↔  draft.tex', remote: 'sections/web.tex' },
    base: 'Old manuscript',
    conflict: true,
    blocks: [
      shared('First page of notes\n'.repeat(21)),
      block(
        'Here are some additional notes for the memo. But also a reminder to check the template for any updates.\n',
        'Here are some additional notes for the memo. But also some mistakes.\n',
      ),
      shared('following lines\n'.repeat(26)),
      block('本地内容\n第二段\n', '云端内容\n'),
      shared('the end\n'),
    ],
  },
};
try {
  for (const name of ['review', 'sidebar']) {
    const css = read('assets/ui.css') + read('assets/' + name + '.css');
    for (const width of name === 'review' ? [980, 450, 320] : [172, 260, 136]) {
      await page.setViewportSize({ width, height: 810 });
      await page.setContent(`<!doctype html><meta charset="utf-8"><style>body{--vscode-font-size:13px;--vscode-editor-font-size:14px;--vscode-editor-font-family:Menlo,monospace;--vscode-font-family:system-ui;--vscode-foreground:#262a32;--vscode-sideBar-background:#f7f8fb;--vscode-panel-border:#dce1e8;}
      body.vscode-dark{--vscode-foreground:#e6e7ea;--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#191a1d;--vscode-descriptionForeground:#b2b8c3;--vscode-textLink-foreground:#8ac4ff;--vscode-panel-border:#45474d}
      ${css}</style><body>${name === 'review' ? review : '<main id="app"></main>'}</body>`);
      await page.evaluate(() => {
        window.sent = [];
        window.acquireVsCodeApi = () => ({ postMessage(message) { window.sent.push(message); }, setState() {} });
      });
      await page.addScriptTag({ content: read(name === 'review' && process.env.REVIEW_JS ? process.env.REVIEW_JS : 'dist/' + name + '.js') });
      await page.evaluate((d) => window.dispatchEvent(new MessageEvent('message', { data: d })), data[name]);
      await page.locator('.jump').first().waitFor({ timeout: 3000 });
      if (name === 'review') {
        assert.equal(await page.locator('#localPath').textContent(), 'chapters/local  ↔  draft.tex');
        assert.equal(await page.locator('#remotePath').textContent(), 'sections/web.tex');
        assert.equal(await page.locator('#localPath').getAttribute('title'), 'chapters/local  ↔  draft.tex');
        assert.equal(await page.locator('#remotePath').getAttribute('title'), 'sections/web.tex');
        assert.equal(await page.locator('#chunk-1 .version.local strong').textContent(), '本地文件');
        assert.equal(await page.locator('#chunk-1 .version.remote strong').textContent(), '网页文件');
        const local = await page.locator('#chunk-1 .version.local').boundingBox();
        const remote = await page.locator('#chunk-1 .version.remote').boundingBox();
        assert(local && remote && (width < 640 ? local.y < remote.y : local.x < remote.x));
        const origin = await page.locator('.identityBar').evaluate((e) => e.getBoundingClientRect().top);
        await page.locator('main').evaluate((e) => { e.scrollTop = e.scrollHeight; });
        assert(await page.locator('main').evaluate((e) => e.scrollTop > 0));
        assert.equal(await page.locator('.identityBar').evaluate((e) => e.getBoundingClientRect().top), origin);
        assert(await page.locator('#localPath').isVisible());
        assert(await page.locator('#remotePath').isVisible());
        await page.locator('main').evaluate((e) => { e.scrollTop = 0; });
      }
      for (const dark of [false, true]) {
        await page.evaluate((d) => document.body.classList.toggle('vscode-dark', d), dark);
        const overflow = await page.evaluate(() =>
          [
            document.documentElement,
            ...document.querySelectorAll('main, .frame, .card,.version,.source, .file, .jump,footer'),
          ]
            .filter((el) => el.scrollWidth > el.clientWidth + 1)
            .map((n) => n.className || n.tagName),
        );
        assert.deepEqual(overflow, [], name + ' ' + width + ' ' + overflow);
        await page.screenshot({ path: join(out, name + '-' + width + (dark ? '-dark' : '') + '.png') });
      }
      if (name === 'review') {
        await page.locator('#next').click();
        await page.locator('#jumps [aria-current]').getByText(/49/).waitFor({ timeout: 3000 });
        assert(
          await page
            .locator('#chunk-3')
            .evaluate((node) => node.getBoundingClientRect().top < window.innerHeight / 2),
        );
        await page.locator('#chunk-3 .version.remote .take').click();
        const draft = await page.evaluate(() => window.sent.filter((m) => m.kind === 'draft').at(-1));
        assert.equal(draft.blocks[3].value, data.review.blocks[3].remote);
        assert.equal(draft.blocks[3].open, false);
      }
      if (name === 'sidebar') {
        await page.evaluate(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                kind: 'model',
                browser: {
                  state: '已检查 2 对',
                  local: '项目 · ' + '1'.repeat(24),
                  detail: '一致 1 · 待处理 1',
                  connected: true,
                  project: {
                    count: '本地 2 · 网页 2 · 配对 2',
                    mode: '自动双向',
                    rows: [
                      { local: 'main.tex', path: 'main.tex', status: '已一致' },
                      {
                        local: 'chapters/long_file_name_paper.tex',
                        path: 'notes/paper.tex',
                        status: '首次不同 · 请审阅',
                      },
                    ],
                  },
                },
              },
            }),
          );
        });
        await page.locator('article.file').getByText('首次不同 · 请审阅').waitFor({ timeout: 3000 });
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        await page.screenshot({ path: join(out, 'browser-project-' + width + '.png') });
      }
      await page.goto('about:blank');
    }
  }
  // Show both independent webviews at the same widths as the desktop test.
  await page.setViewportSize({ width: 1153, height: 806 });
  await page.setContent(
    '<style>body{margin:0;display:grid;grid-template-columns:172px 1fr;gap:1px;background:#d0d5dc}iframe{border:0;width:100%;height:100vh}</style><iframe name="sidebar"></iframe><iframe name="review"></iframe>',
  );
  for (const name of ['sidebar', 'review']) {
    const frame = page.frame({ name });
    const css = read('assets/ui.css') + read('assets/' + name + '.css');
    await frame.setContent(
      `<!doctype html><meta charset="utf-8"><style>body{--vscode-font-size:13px;--vscode-editor-font-size:14px;--vscode-editor-font-family:Menlo,monospace;--vscode-font-family:system-ui;--vscode-foreground:#262a32;--vscode-sideBar-background:#f7f8fb;--vscode-panel-border:#dce1e8;--vscode-editor-background:white;background:white}${css}</style><body>${name === 'review' ? review : '<main id="app"></main>'}</body>`,
    );
    await frame.evaluate(() => {
      window.acquireVsCodeApi = () => ({ postMessage() {}, setState() {} });
    });
    await frame.addScriptTag({ content: read(name === 'review' && process.env.REVIEW_JS ? process.env.REVIEW_JS : 'dist/' + name + '.js') });
    await frame.evaluate((d) => window.dispatchEvent(new MessageEvent('message', { data: d })), data[name]);
    await frame.locator('.jump').first().waitFor({ timeout: 3000 });
  }
  await page.screenshot({ path: join(out, 'conflicts.png') });
  assert.deepEqual(errors, []);
  console.log('Verified six viewport sizes, two color themes and conflict navigation.');
} finally {
  await browser.close();
}

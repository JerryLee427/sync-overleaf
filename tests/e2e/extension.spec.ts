import { test, expect } from '../fixtures/browser/extension';

test('packaged popup opens a console with explicitly disabled writes', async ({ page, context, extensionId }) => {
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const opened = context.waitForEvent('page');
  await page.getByRole('button', { name: '打开同步控制台' }).click();
  const consolePage = await opened;
  await consolePage.waitForLoadState();
  await expect(consolePage).toHaveURL(`chrome-extension://${extensionId}/sync.html`);
  await expect(consolePage.getByRole('heading', { name: 'Overleaf–Local Sync' })).toBeVisible();
  await expect(consolePage.getByRole('button', { name: '建立连接' })).toBeDisabled();
  await expect(consolePage.getByRole('button', { name: '立即同步' })).toBeDisabled();
});

// This is injected file-handle logic, never evidence of native FSA authorization.
test('console scans an offline directory fixture and preserves root-mode semantics', async ({ page, extensionId }) => {
  const { installLocalDirectoryFixture } = await import('../fixtures/browser/local-fixture');
  await page.addInitScript(installLocalDirectoryFixture);
  await page.goto(`chrome-extension://${extensionId}/sync.html`);
  await page.getByRole('button', { name: '选择本地目录' }).click();
  await expect(page.getByRole('status')).toContainText('本地只读扫描完成');
  await expect(page.locator('#scan-counts')).toContainText('纳入 3 · 排除 1 个路径 · 不可读 0');
  await expect(page.locator('#files img')).toHaveCount(0);
  await page.locator('#project-title').fill('paper-online');
  await expect(page.locator('#root-comparison')).toContainText('严格模式根名称不一致');
  await page.locator('#mode').selectOption('root-name-flexible');
  await expect(page.locator('#root-comparison')).toContainText('内部路径仍须完全一致');
  await expect(page.getByRole('button', { name: '立即同步' })).toBeDisabled();
});

test('packaged MAIN/ISOLATED diagnostic relay stays fail-closed on an offline project', async ({ page, context, extensionId }) => {
  const projectId = '0123456789abcdef01234567';
  await context.route('https://www.overleaf.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Offline project fixture</title><h1>Offline fixture — no authenticated project</h1>' }));
  const project = await context.newPage();
  await project.goto(`https://www.overleaf.com/project/${projectId}`);
  await page.goto(`chrome-extension://${extensionId}/sync.html`);
  await expect(page.locator('#project-tab option')).toHaveCount(2);
  const optionValue = await page.locator('#project-tab option').nth(1).getAttribute('value');
  await page.locator('#project-tab').selectOption(optionValue!);
  await page.getByRole('button', { name: '诊断能力' }).click();
  await expect(page.locator('#cloud-summary')).toContainText('诊断完成');
  await expect(page.locator('#capabilities')).toContainText('局部文本写入 · 待验证');
  await expect(page.getByRole('button', { name: '立即同步' })).toBeDisabled();
});

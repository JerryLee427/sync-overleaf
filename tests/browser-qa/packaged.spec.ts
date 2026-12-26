import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../fixtures/browser/extension';
import { memoNames, memoRoot } from './disk-fixture';

const memoFiles = memoNames.map((name) => {
  const bytes = readFileSync(join(memoRoot, name));
  return {
    name,
    bytes: [...bytes],
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
});

test('popup closure leaves console open with no runtime page errors and disabled writes', async ({
  page,
  context,
  extensionId,
}) => {
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const opened = context.waitForEvent('page');
  await page.getByRole('button', { name: '打开同步控制台' }).click();
  const consolePage = await opened;
  const errors: string[] = [];
  consolePage.on('pageerror', (error) => errors.push(error.name));
  await page.close();
  await expect(consolePage.locator('#recovery-summary')).toContainText('历史绑定 0 · 待恢复任务 0');
  await expect(consolePage.getByRole('button', { name: '建立连接' })).toBeDisabled();
  await expect(consolePage.getByRole('button', { name: '立即同步' })).toBeDisabled();
  expect(errors).toEqual([]);
});

test('records native extension-origin API availability without requesting a directory grant', async ({
  page,
  extensionId,
}) => {
  await page.goto(`chrome-extension://${extensionId}/sync.html`);
  const available = await page.evaluate(() => ({
    protocol: location.protocol,
    secure: isSecureContext,
    picker: typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker,
    observer: typeof (window as unknown as { FileSystemObserver?: unknown }).FileSystemObserver,
    indexedDB: typeof indexedDB,
  }));
  expect(available.protocol).toBe('chrome-extension:');
  expect(available.secure).toBe(true);
  await test
    .info()
    .attach('api-availability-NOT-native-grant', {
      body: JSON.stringify(available),
      contentType: 'application/json',
    });
});

test('simulated picker scans fictional text and PNG byte oracles then reload loses unsaved handle', async ({
  page,
  extensionId,
}) => {
  await page.addInitScript((files) => {
    const handles = files.map((entry) => ({
      kind: 'file' as const,
      name: entry.name,
      async getFile() {
        return new File([new Uint8Array(entry.bytes)], entry.name, { lastModified: 1 });
      },
      async createWritable() {
        throw new Error('Read-only fixture');
      },
    }));
    const root = {
      kind: 'directory',
      name: 'Memo_Template',
      async queryPermission() {
        return 'granted';
      },
      async requestPermission() {
        throw new Error('Simulated grant must never masquerade as native');
      },
      async *entries() {
        for (const handle of handles) yield [handle.name, handle];
      },
      async getFileHandle(name: string) {
        const handle = handles.find((entry) => entry.name === name);
        if (!handle) throw new DOMException('Missing', 'NotFoundError');
        return handle;
      },
      async resolve(handle: unknown) {
        const found = handles.find((entry) => entry === handle);
        return found ? [found.name] : null;
      },
    };
    Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: async () => root });
  }, memoFiles);
  await page.goto(`chrome-extension://${extensionId}/sync.html`);
  await page.getByRole('button', { name: '选择本地目录' }).click();
  await expect(page.locator('#scan-counts')).toContainText('纳入 3 · 排除 0 个路径 · 不可读 0');
  for (const file of memoFiles) {
    const row = page.locator('#files tr').filter({ hasText: file.name });
    await expect(row.locator('td').nth(2)).toHaveText(String(file.size));
    await expect(row.locator('td').nth(3)).toHaveText(file.sha256);
  }
  await page.reload();
  await expect(page.locator('#local-summary')).toHaveText('尚未选择目录');
  await expect(page.getByRole('button', { name: '重新扫描', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '应用规则并重新扫描', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '立即同步' })).toBeDisabled();
});

test('simulated native AbortError returns cancelled without claiming a selected directory', async ({
  page,
  extensionId,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      value: async () => {
        throw new DOMException('User cancelled', 'AbortError');
      },
    });
  });
  await page.goto(`chrome-extension://${extensionId}/sync.html`);
  await page.getByRole('button', { name: '选择本地目录' }).click();
  await expect(page.getByRole('status')).toContainText('cancelled');
  await expect(page.locator('#local-summary')).toHaveText('尚未选择目录');
  await expect(page.getByRole('button', { name: '建立连接' })).toBeDisabled();
});

// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { Blob, File } from 'node:buffer';
import { webcrypto, createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createDiskFixture, memoNames, memoRoot } from './disk-fixture';

let fixture: ReturnType<typeof createDiskFixture>;
const text = (id: string) => document.getElementById(id)!.textContent ?? '';
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const set = (id: string, value: string, event = 'change') => {
  (document.getElementById(id) as HTMLInputElement).value = value;
  document.getElementById(id)!.dispatchEvent(new Event(event));
};
async function choose() {
  button('choose-root').click();
  await vi.waitFor(() => expect(text('status')).toContain('本地只读扫描完成'));
}
beforeEach(async () => {
  vi.resetModules();
  fixture = createDiskFixture();
  document.documentElement.innerHTML = readFileSync('src/entrypoints/sync/index.html', 'utf8').replace(
    /<script[^>]*>[\s\S]*?<\/script>/g,
    '',
  );
  vi.stubGlobal('Blob', Blob);
  vi.stubGlobal('File', File);
  vi.stubGlobal('crypto', webcrypto);
  // jsdom's DOMException belongs to another Error realm. Use a same-realm named
  // Error for simulated failures; native browser DOMException remains unverified.
  vi.stubGlobal(
    'DOMException',
    class FixtureDOMException extends Error {
      constructor(message: string, name = 'Error') {
        super(message);
        this.name = name;
      }
    },
  );
  vi.stubGlobal(
    'showDirectoryPicker',
    vi.fn(async () => fixture.root),
  );
  vi.stubGlobal('chrome', { tabs: { query: vi.fn(async () => []) }, runtime: { sendMessage: vi.fn() } });
  const { mountConsole } = await import('../../src/ui/console');
  mountConsole();
});
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.unstubAllGlobals();
  rmSync(fixture.workspace, { recursive: true });
});

it('shows exact text/PNG sizes and independent SHA-256 while all writes stay disabled', async () => {
  await choose();
  expect(text('scan-counts')).toContain('纳入 3 · 排除 0 个路径 · 不可读 0');
  for (const name of memoNames) {
    const bytes = readFileSync(join(fixture.rootPath, name));
    const cells = [...document.querySelectorAll('#files tr')]
      .find((row) => row.firstChild?.textContent === name)!
      .querySelectorAll('td');
    expect(cells[2]!.textContent).toBe(String(bytes.length));
    expect(cells[3]!.textContent).toBe(createHash('sha256').update(bytes).digest('hex'));
  }
  expect(button('connect').disabled && button('sync').disabled).toBe(true);
  expect(fixture.stats.writes).toBe(0);
  expect(text('local-summary')).toContain('尚未保存有效绑定');
});

it('rejects strict root mismatch, permits flexible precheck, applies ignore/reinclude without deleting', async () => {
  writeFileSync(join(fixture.rootPath, 'build.aux'), 'temporary');
  await choose();
  set('project-title', 'Memo_Template', 'input');
  expect(text('root-comparison')).toContain('根名称预检通过');
  set('project-title', 'online-title', 'input');
  expect(text('root-comparison')).toContain('严格模式根名称不一致');
  set('mode', 'root-name-flexible');
  expect(text('root-comparison')).toContain('根名称预检通过 · 内部路径仍须完全一致');
  set('ignore-rules', '*.png\n!figure.png');
  button('preview-scope').click();
  await vi.waitFor(() => expect(text('status')).toContain('本地只读扫描完成'));
  expect(text('files')).toContain('figure.png');
  set('ignore-mode', 'custom');
  set('ignore-rules', '*.png');
  button('preview-scope').click();
  await vi.waitFor(() => expect(text('scan-counts')).toContain('纳入 3 · 排除 1 个路径'));
  expect(text('files')).toContain('build.aux');
  expect(readFileSync(join(fixture.rootPath, 'figure.png'))).toEqual(readFileSync(join(memoRoot, 'figure.png')));
  expect(fixture.stats.writes).toBe(0);
});

it('cancelled picker preserves current selection and never prompts for restoration access', async () => {
  await choose();
  const summary = text('local-summary');
  vi.stubGlobal(
    'showDirectoryPicker',
    vi.fn(async () => {
      throw new DOMException('Cancelled', 'AbortError');
    }),
  );
  button('choose-root').click();
  await vi.waitFor(() => expect(text('status')).toContain('cancelled'));
  expect(text('local-summary')).toBe(summary);
  expect(fixture.stats.permissionRequests).toBe(0);
  button('scan').click();
  await vi.waitFor(() => expect(text('status')).toContain('本地只读扫描完成'));
});

it('cancels an in-flight scan then permits a fresh complete scan', async () => {
  await choose();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.control.beforeRead = () => held;
  button('scan').click();
  await vi.waitFor(() => expect(button('stop-scan').disabled).toBe(false));
  button('stop-scan').click();
  release();
  delete fixture.control.beforeRead;
  await vi.waitFor(() => expect(text('status')).toContain('cancelled'));
  expect(text('scan-counts')).toContain('扫描未完成');
  button('scan').click();
  await vi.waitFor(() => expect(text('status')).toContain('本地只读扫描完成'));
  expect(text('scan-counts')).toContain('纳入 3');
});

it('reports simulated permission loss and visibility restoration without inventing success', async () => {
  await choose();
  fixture.control.permission = 'denied';
  button('scan').click();
  await vi.waitFor(() => expect(text('status')).toContain('permission-required'));
  expect(text('scan-counts')).toContain('不可读/总数未知');
  expect(button('sync').disabled).toBe(true);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new Event('visibilitychange'));
  expect(text('watch-summary')).toContain('需复核');
  expect(fixture.stats.permissionRequests).toBe(0);
});

it('keeps one ignore snapshot during scanning and applies edited rules only on the next preview', async () => {
  await choose();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.control.beforeRead = () => held;
  button('scan').click();
  await vi.waitFor(() => expect(button('preview-scope').disabled).toBe(true));
  set('ignore-rules', '*.png');
  release();
  delete fixture.control.beforeRead;
  await vi.waitFor(() => expect(text('status')).toContain('本地只读扫描完成'));
  expect(text('scan-counts')).toContain('纳入 3 · 排除 0');
  button('preview-scope').click();
  await vi.waitFor(() => expect(text('scan-counts')).toContain('纳入 2 · 排除 1'));
  expect(readFileSync(join(fixture.rootPath, 'figure.png'))).toEqual(readFileSync(join(memoRoot, 'figure.png')));
  expect(fixture.stats.writes).toBe(0);
});

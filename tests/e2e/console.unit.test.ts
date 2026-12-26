// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mountConsole } from '../../src/ui/console';
import { installLocalDirectoryFixture } from '../fixtures/browser/local-fixture';

beforeEach(() => {
  const html = readFileSync('src/entrypoints/sync/index.html', 'utf8');
  document.documentElement.innerHTML = html.replace(/<script[^>]*>[\s\S]*?<\/script>/g, '');
  vi.stubGlobal('chrome', { tabs: { query: vi.fn(async () => []) }, runtime: { sendMessage: vi.fn() } });
  installLocalDirectoryFixture();
});
afterEach(() => { window.dispatchEvent(new Event('pagehide')); vi.unstubAllGlobals(); });

it('renders a scanned project safely, applies default ignores and keeps writes disabled', async () => {
  mountConsole();
  (document.getElementById('choose-root') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(document.getElementById('status')?.textContent).toContain('本地只读扫描完成'));
  expect(document.getElementById('scan-counts')?.textContent).toContain('纳入 3 · 排除 1 个路径 · 不可读 0');
  expect(document.querySelector('#files img')).toBeNull();
  expect(document.getElementById('files')?.textContent).toContain('<img onerror=alert(1)>.txt');
  expect(document.getElementById('files')?.textContent).toContain('plot.pdf');
  expect((document.getElementById('connect') as HTMLButtonElement).disabled).toBe(true);
  expect((document.getElementById('sync') as HTMLButtonElement).disabled).toBe(true);
  expect(document.getElementById('files')?.textContent).toMatch(/[a-f0-9]{64}/);
});

it('switches strict root-name precheck to flexible without changing relative-path requirements', async () => {
  mountConsole();
  (document.getElementById('choose-root') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(document.getElementById('status')?.textContent).toContain('本地只读扫描完成'));
  const title = document.getElementById('project-title') as HTMLInputElement;
  title.value = 'paper-online'; title.dispatchEvent(new Event('input'));
  expect(document.getElementById('root-comparison')?.textContent).toContain('严格模式根名称不一致');
  const mode = document.getElementById('mode') as HTMLSelectElement;
  mode.value = 'root-name-flexible'; mode.dispatchEvent(new Event('change'));
  expect(document.getElementById('root-comparison')?.textContent).toContain('根名称预检通过 · 内部路径仍须完全一致');
  const ignoreMode = document.getElementById('ignore-mode') as HTMLSelectElement;
  ignoreMode.value = 'custom';
  (document.getElementById('ignore-rules') as HTMLTextAreaElement).value = 'figures/';
  (document.getElementById('preview-scope') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(document.getElementById('scan-counts')?.textContent).toContain('纳入 3 · 排除 1 个路径'));
  expect(document.getElementById('files')?.textContent).toContain('build.aux');
  expect(document.getElementById('files')?.textContent).not.toContain('plot.pdf');
});

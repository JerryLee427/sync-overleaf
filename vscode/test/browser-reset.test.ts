import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { CLOUD, type Outcome, type Request, type Snapshot } from '../../src/browser/protocol';
import { BindingGuard } from '../src/browser/transfer';
import { BrowserSync, pendingDetails } from '../src/browser/sync';
import { ConfigStore } from '../src/browser/mappings';
import { gitResetId, listBindings, resetBinding } from '../src/bindings';

vi.mock('vscode', () => ({ window: { showWarningMessage: async () => undefined } }));
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

test.each([true, false])('reset isolates browser history and invalidates old %s session', async projectSession => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'browser-reset-')));
  roots.push(root);
  const home = join(root, 'storage');
  const page: Snapshot = {
    projectId: 'a'.repeat(24), documentId: 'd'.repeat(24), editorEpoch: randomUUID(), generation: 0,
    text: 'shared\n', blocked: '', server: 'match', path: 'a.tex',
  };
  const link = { connected: true, site: CLOUD, request: async (_request: Request): Promise<Outcome> =>
    ({ kind: 'page', snapshot: { ...page } }) };
  await writeFile(join(root, 'a.tex'), page.text);
  await new ConfigStore(home, root, page.projectId, CLOUD).save(undefined,
    [{ local: 'a.tex', path: page.path, documentId: page.documentId }], [], 'preview');
  const guard = new BindingGuard(home, root, () => true, projectSession);
  expect(await guard.prepare(CLOUD, page.projectId)).toEqual([]);
  await guard.activate(CLOUD, page.projectId);
  const sync = new BrowserSync(home, root, 'a.tex', link, () => undefined, guard);
  expect((await sync.check()).equal).toBe(true);
  await writeFile(join(root, 'a.tex'), 'local\n');
  expect((await sync.check()).base).toBeTruthy();
  const previous = await sync.check();
  const binding = (await listBindings(home)).find(b => b.kind === 'browser');
  expect(binding).toBeDefined();
  await resetBinding(home, binding!);
  await expect(guard.verify(CLOUD, page.projectId, 'a.tex', page)).rejects.toThrow();
  await expect(sync.check()).rejects.toThrow();
  await expect(new BrowserSync(home, root, 'a.tex', link, () => undefined, guard).scan(page, '')).rejects.toThrow();
  await expect(sync.apply(previous, 'push', () => {})).rejects.toThrow();
  expect(await (await import('node:fs/promises')).readFile(join(root, 'a.tex'), 'utf8')).toBe('local\n');

  const next = new BindingGuard(home, root, () => true, false);
  expect(await next.prepare(CLOUD, page.projectId)).toEqual([]);
  await next.activate(CLOUD, page.projectId);
  expect(await gitResetId(home, root)).toBe('');
  const fresh = new BrowserSync(home, root, 'a.tex', link, () => undefined, next);
  const review = await fresh.check();
  expect(review.state).toBe('首次待对齐');
  expect(review.base).toBeUndefined();
  expect(review.resetId).toBeTruthy();
});

test('reconnect accepts only the requested origin and project', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'browser-target-')));
  roots.push(root);
  const home = join(root, 'storage');
  const requested = { site: CLOUD, projectId: 'a'.repeat(24) };
  const guard = new BindingGuard(home, root, () => true, false, undefined, requested);
  await expect(guard.prepare(CLOUD, 'b'.repeat(24))).rejects.toThrow(/不符/);
  expect(await guard.prepare(CLOUD, requested.projectId)).toEqual([]);
  await guard.activate(CLOUD, requested.projectId);
  await expect(guard.verify(CLOUD, 'b'.repeat(24))).rejects.toThrow(/不符/);
});

test('new browser project consumes the reset marker only after pairings are saved', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'browser-project-reset-')));
  roots.push(root);
  const home = join(root, 'storage'), project = 'a'.repeat(24);
  const store = new ConfigStore(home, root, project, CLOUD);
  const mapping = { local: 'a.tex', path: 'a.tex', documentId: 'd'.repeat(24) };
  await store.save(undefined, [mapping], [], 'auto');
  const binding = (await listBindings(home))[0]!;
  await resetBinding(home, binding);
  expect(await gitResetId(home, root)).toBeTruthy();
  const guard = new BindingGuard(home, root, () => true, true);
  const conflicts = await guard.prepare(CLOUD, project);
  expect(conflicts).toEqual([]);
  await expect(guard.finalize(CLOUD, project, conflicts!, async () => { throw Error('cancelled'); }))
    .rejects.toThrow('cancelled');
  expect(await gitResetId(home, root)).toBeTruthy();
  await guard.prepare(CLOUD, project);
  const saved = await guard.finalize(CLOUD, project, [], () => store.save(undefined, [mapping], [], 'preview'));
  expect(saved?.mode).toBe('preview');
  expect(await gitResetId(home, root)).toBe('');
  await guard.verify(CLOUD, project, mapping.local, mapping);
});

test('pending details describe direction and compare both actual files with target', () => {
  const page = { text: 'old web' };
  const details = pendingDetails({ state: '上次写入待核验', local: { text: 'after' }, page,
    hold: { time: 1, direction: 'merge', raw: 'old local', page, target: 'after' } } as never);
  expect(details).toContain('逐行合并');
  expect(details).toContain('计划写入本地和网页');
  expect(details).toContain('当前本地符合目标');
  expect(details).toContain('当前网页不符合目标');
});

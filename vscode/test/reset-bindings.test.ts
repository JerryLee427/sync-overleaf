import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLOUD, SITE } from '../../src/browser/protocol';
import { assertNoPending, browserResetId, consumeGitResetId, gitResetId, inspectBindings, listBindings, projectGuardDir, releaseBinding, resetBinding } from '../src/bindings';
import { ConfigStore } from '../src/browser/mappings';
import { sha } from '../src/local';
import { binding, browserDir, pair, serialize, Store, withLock } from '../src/store';

const temporary: string[] = [];
afterEach(async () => { for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true }); });
const project = '1'.repeat(24), other = '2'.repeat(24), doc = '3'.repeat(24);
const id = '5a6eb1cb-b519-40b9-9422-7a6b5dd43588';
async function setup() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'reset-bindings-')));
  temporary.push(temp);
  const home = join(temp, 'storage'), root = join(temp, 'paper');
  await mkdir(root);
  await mkdir(home);
  await writeFile(join(root, 'a.tex'), 'local content');
  return { temp, home, root };
}
function browserJob(root: string, site = SITE, projectId = project) {
  return { id, time: 1679999999000, site, root, local: 'a.tex', raw: 'local content',
    page: { projectId, documentId: doc, path: 'a.tex', text: 'remote content' },
    direction: 'push' as const, target: 'local content' };
}
async function writePending(home: string, root: string, job = browserJob(root)) {
  const dir = browserDir(home, root);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'pending.json'), serialize(job));
}
const browserDirFor = (home: string, root: string, site = SITE, projectId = project) =>
  join(browserDir(home, root), 'project-' + sha(JSON.stringify([site, projectId])));

test('browser reset archives the exact pending and binding, preserves backups, rotates generation and leaves both documents alone', async () => {
  const { home, root } = await setup();
  const config = new ConfigStore(home, root, project, SITE);
  await config.save(undefined, [{ local: 'a.tex', path: 'a.tex', documentId: doc }], [], 'auto');
  await writePending(home, root);
  const base = browserDir(home, root), dir = browserDirFor(home, root);
  const before = await readFile(join(base, 'pending.json'), 'utf8');
  await writeFile(join(dir, 'old-draft.json'), 'saved draft');
  const entry = (await inspectBindings(home)).bindings[0]!;
  expect(entry.pendingSummary).toMatchObject({ direction: '本地 → 网页', files: ['a.tex'] });
  await expect(releaseBinding(home, entry)).rejects.toThrow(/待核验/);
  expect(await browserResetId(home, root, SITE, project)).toBe('');
  await resetBinding(home, entry);
  expect(await listBindings(home)).toEqual([]);
  expect(await browserResetId(home, root, SITE, project)).toMatch(/^[a-f0-9-]{36}$/);
  expect(await gitResetId(home, root)).toMatch(/^[a-f0-9-]{36}$/);
  const archived = await readdir(join(base, 'released-bindings'));
  expect(archived).toHaveLength(1);
  expect(await readFile(join(base, 'released-bindings', archived[0]!), 'utf8')).toBe(before);
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local content');
  expect(await readFile(join(dir, 'old-draft.json'), 'utf8')).toBe('saved draft');
  await expect(readFile(join(base, 'pending.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(resetBinding(home, entry)).rejects.toThrow();
});

test('offline single-file pending without a project binding remains visible and can be safely archived', async () => {
  const { home, root } = await setup();
  await writePending(home, root);
  expect(await listBindings(home)).toEqual([]);
  const inspection = await inspectBindings(home);
  expect(inspection.problems).toEqual([]);
  const entry = inspection.bindings[0]!;
  expect(entry).toMatchObject({ kind: 'browser', root, projectId: project, site: SITE, synthetic: true, pending: true });
  await resetBinding(home, entry);
  expect((await inspectBindings(home)).bindings).toEqual([]);
  expect(await browserResetId(home, root, SITE, project)).toBeTruthy();
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local content');
});

test('a changed pending record or binding revision after confirmation refuses to reset', async () => {
  const { home, root } = await setup();
  const config = new ConfigStore(home, root, project, SITE);
  const saved = await config.save(undefined, [{ local: 'a.tex', path: 'a.tex', documentId: doc }], [], 'preview');
  await writePending(home, root);
  const entry = (await inspectBindings(home)).bindings[0]!;
  await writePending(home, root, { ...browserJob(root), target: 'changed' });
  await expect(resetBinding(home, entry)).rejects.toThrow(/变化|无效/);
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local content');
  const changed = (await inspectBindings(home)).bindings[0]!;
  await config.save(saved, [], [], 'preview');
  await expect(resetBinding(home, changed)).rejects.toThrow(/变化|无效/);
  expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toContain('changed');
});

test('an unrelated pending operation is never archived when resetting another project', async () => {
  const { home, root } = await setup();
  await new ConfigStore(home, root, project, SITE).save(undefined, [], [], 'preview');
  await writePending(home, root, browserJob(root, SITE, other));
  const entry = (await listBindings(home))[0]!;
  const contents = await readFile(join(browserDir(home, root), 'pending.json'), 'utf8');
  await resetBinding(home, entry);
  expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toBe(contents);
  expect((await inspectBindings(home)).bindings[0]).toMatchObject({ synthetic: true, projectId: other });
  await expect(assertNoPending(home, root)).rejects.toThrow(/待核验/);
});

test('Git reset archives the entire uncertain journal and preserves backups', async () => {
  const { home, root } = await setup();
  const s = new Store(home, project), b = binding(project, root), p = pair('a.tex', 'a.tex');
  b.pairs = [p];
  b.pending = { id, time: 1679999999000, head: 'head', mode: 'preview', manual: true,
    steps: [{ id: p.id, local: p.local, cloud: p.cloud, beforeLocal: 'before', beforeRemote: 'remote', target: 'target' }] };
  await mkdir(s.dir, { recursive: true });
  await s.save(b);
  await mkdir(join(s.dir, 'history'));
  await writeFile(join(s.dir, 'history', 'old'), 'saved');
  const entry = (await inspectBindings(home)).bindings[0]!;
  expect(entry).toMatchObject({ kind: 'git', site: CLOUD, pending: true });
  expect(entry.pendingSummary).toMatchObject({
    files: ['a.tex'], direction: '手动同步 · 预计更新网页 1 份、本地 1 份',
  });
  expect((await listBindings(home))[0]!.pendingSummary).toBeUndefined();
  const before = await readFile(join(s.dir, 'binding.json'), 'utf8');
  await resetBinding(home, entry);
  const archived = await readdir(join(s.dir, 'released-bindings'));
  expect(archived).toHaveLength(1);
  expect(await readFile(join(s.dir, 'released-bindings', archived[0]!), 'utf8')).toBe(before);
  expect(await readFile(join(s.dir, 'history', 'old'), 'utf8')).toBe('saved');
  expect(await s.config()).toBeUndefined();
  expect(await gitResetId(home, root)).toBeTruthy();
  // A later switch from Git to browser must not reuse this project's old base.
  expect(await browserResetId(home, root, CLOUD, project)).toBeTruthy();
});

test('Git preview counts normalize line endings and fall back safely when data cannot be decoded', async () => {
  const { home, root } = await setup();
  const store = new Store(home, project), git = binding(project, root), p = pair('a.tex', 'a.tex');
  git.pairs = [p];
  git.pending = { id, time: 1, head: 'head', mode: 'preview', manual: false,
    steps: [{ id: p.id, local: p.local, cloud: p.cloud, beforeLocal: 'same\r\n', beforeRemote: 'old\n', target: 'same\n' }] };
  await mkdir(store.dir, { recursive: true });
  await store.save(git);
  expect((await inspectBindings(home)).bindings[0]!.pendingSummary?.direction)
    .toBe('项目同步 · 预计更新网页 1 份、本地 0 份');
  git.pending.steps[0]!.beforeLocal = 'invalid\0text';
  await store.save(git);
  expect((await inspectBindings(home)).bindings[0]!.pendingSummary?.direction).toBe('项目同步');
});

test('active project or workspace writer prevents reset and leaves pending intact', async () => {
  const { home, root } = await setup();
  await writePending(home, root);
  const entry = (await inspectBindings(home)).bindings[0]!;
  await withLock(projectGuardDir(home, SITE, project), async () => {
    await expect(resetBinding(home, entry)).rejects.toThrow(/另一个任务/);
  });
  await withLock(browserDir(home, root), async () => {
    await expect(resetBinding(home, entry)).rejects.toThrow(/另一个任务/);
  });
  expect((await inspectBindings(home)).bindings).toHaveLength(1);
});

test('reset of one browser project does not rotate another project generation', async () => {
  const { home, root } = await setup();
  const a = new ConfigStore(home, root, project, SITE);
  const b = new ConfigStore(home, root, other, CLOUD);
  await a.save(undefined, [], [], 'preview');
  await b.save(undefined, [], [], 'preview');
  const first = (await listBindings(home)).find(x => x.projectId === project)!;
  await resetBinding(home, first);
  const generation = await browserResetId(home, root, SITE, project);
  const second = (await listBindings(home)).find(x => x.projectId === other)!;
  await resetBinding(home, second);
  expect(await browserResetId(home, root, SITE, project)).toBe(generation);
  expect(await browserResetId(home, root, CLOUD, other)).toBeTruthy();
});

test('one-time preview requirement can be consumed without clearing browser generation', async () => {
  const { home, root } = await setup();
  await writePending(home, root);
  const entry = (await inspectBindings(home)).bindings[0]!;
  await resetBinding(home, entry);
  const preview = await gitResetId(home, root);
  const browserGeneration = await browserResetId(home, root, SITE, project);
  await expect(consumeGitResetId(home, root, id)).rejects.toThrow(/变化|无效/);
  expect(await gitResetId(home, root)).toBe(preview);
  await withLock(browserDir(home, root), () => consumeGitResetId(home, root, preview));
  expect(await gitResetId(home, root)).toBe('');
  expect(await browserResetId(home, root, SITE, project)).toBe(browserGeneration);
});

test.each(['browser', 'git'] as const)('both pending operations can be independently reset, starting with %s', async (first) => {
  const { home, root } = await setup();
  await new ConfigStore(home, root, other, SITE).save(undefined,
    [{ local: 'a.tex', path: 'a.tex', documentId: doc }], [], 'preview');
  await writePending(home, root, browserJob(root, SITE, other));
  const store = new Store(home, project), git = binding(project, root), p = pair('a.tex', 'a.tex');
  git.pairs = [p];
  git.pending = { id, time: 1, head: 'head', mode: 'preview', manual: true,
    steps: [{ id: p.id, local: p.local, cloud: p.cloud, beforeLocal: 'l', beforeRemote: 'r', target: 't' }] };
  await mkdir(store.dir, { recursive: true });
  await store.save(git);
  const originalPending = await readFile(join(browserDir(home, root), 'pending.json'), 'utf8');
  const originalBinding = await readFile(join(store.dir, 'binding.json'), 'utf8');
  const entries = (await inspectBindings(home)).bindings;
  expect(entries).toHaveLength(2);
  await resetBinding(home, entries.find((entry) => entry.kind === first)!);
  if (first === 'git')
    expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toBe(originalPending);
  else
    expect(await readFile(join(store.dir, 'binding.json'), 'utf8')).toBe(originalBinding);
  await expect(assertNoPending(home, root)).rejects.toThrow(/待核验/);
  const remaining = (await inspectBindings(home)).bindings;
  expect(remaining).toHaveLength(1);
  await expect(releaseBinding(home, remaining[0]!)).rejects.toThrow(/待核验/);
  await resetBinding(home, remaining[0]!);
  await expect(assertNoPending(home, root)).resolves.toBeUndefined();
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local content');
});

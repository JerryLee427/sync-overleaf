import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLOUD, SITE } from '../../src/browser/protocol';
import { archiveForSwitch, assertNoPending, browserResetId, consumeGitResetId, gitResetId, gitResetMatches, inspectBindings, markBrowserSwitch, previewGitBinding, projectGuardDir } from '../src/bindings';
import { ConfigStore } from '../src/browser/mappings';
import { decode, sha } from '../src/local';
import { binding, browserDir, pair, serialize, Store, withLock } from '../src/store';
import { fingerprint } from '../src/engine';
import { backupGitPair } from '../src/extension';
import type { BackupEntry } from '../src/backup-data';

vi.mock('vscode', () => ({ window: {} }));

const temporary: string[] = [];
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }); });
const project = '1'.repeat(24), other = '2'.repeat(24), documentId = '3'.repeat(24);
const id = '5a6eb1cb-b519-40b9-9422-7a6b5dd43588';

async function setup() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'switch-archive-')));
  temporary.push(temp);
  const home = join(temp, 'storage'), root = join(temp, 'paper');
  await mkdir(home);
  await mkdir(root);
  await writeFile(join(root, 'a.tex'), 'local source');
  return { home, root };
}
const browserProjectDir = (home: string, root: string, site = SITE, projectId = project) =>
  join(browserDir(home, root), 'project-' + sha(JSON.stringify([site, projectId])));
async function browserPending(home: string, root: string, site = SITE, projectId = project) {
  const job = { id, time: 1679999999000, site, root, local: 'a.tex', raw: 'local source',
    page: { projectId, documentId, path: 'a.tex', text: 'remote source' },
    direction: 'push' as const, target: 'local source' };
  const dir = browserDir(home, root);
  await mkdir(dir, { recursive: true });
  const raw = serialize(job);
  await writeFile(join(dir, 'pending.json'), raw);
  return raw;
}
async function gitPending(home: string, root: string, projectId = project) {
  const store = new Store(home, projectId), value = binding(projectId, root), p = pair('a.tex', 'a.tex');
  Object.assign(p, { base: 'old base', hold: 'old hold', revision: 'old revision', verified: 12 });
  value.pairs = [p];
  value.pending = { id, time: 1679999999000, head: 'head', mode: 'auto', manual: false,
    steps: [{ id: p.id, local: p.local, cloud: p.cloud, beforeLocal: 'before', beforeRemote: 'remote', target: 'target' }] };
  await mkdir(store.dir, { recursive: true });
  await store.save(value);
  return { store, value };
}

test('switching from browser archives the uncertain record, keeps mappings and drafts and starts with fresh preview', async () => {
  const { home, root } = await setup();
  const config = new ConfigStore(home, root, project, SITE);
  const saved = await config.save(undefined, [{ local: 'a.tex', path: 'a.tex', documentId }], [], 'auto');
  const raw = await browserPending(home, root);
  const dir = browserProjectDir(home, root);
  await writeFile(join(dir, 'draft.json'), 'draft');
  const entry = (await inspectBindings(home)).bindings[0]!;
  await archiveForSwitch(home, entry);
  const after = await config.load();
  expect(after).toMatchObject({ mode: 'preview', pairs: saved.pairs });
  expect(after?.revision).not.toBe(saved.revision);
  expect(await browserResetId(home, root, SITE, project)).toBeTruthy();
  expect(await gitResetId(home, root)).toBeTruthy();
  const archived = await readdir(join(browserDir(home, root), 'released-bindings'));
  expect(archived).toHaveLength(1);
  expect(await readFile(join(browserDir(home, root), 'released-bindings', archived[0]!), 'utf8')).toBe(raw);
  expect(await readFile(join(dir, 'draft.json'), 'utf8')).toBe('draft');
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local source');
  await expect(assertNoPending(home, root)).resolves.toBeUndefined();
  await expect(archiveForSwitch(home, entry)).rejects.toThrow();
});

test('switching from Git retains mappings, archives the entire original journal and pauses stale sessions', async () => {
  const { home, root } = await setup();
  const { store, value } = await gitPending(home, root);
  await mkdir(join(store.dir, 'history'));
  await writeFile(join(store.dir, 'history', 'saved'), 'backup');
  const before = await readFile(join(store.dir, 'binding.json'), 'utf8');
  const entry = (await inspectBindings(home)).bindings[0]!;
  await archiveForSwitch(home, entry);
  const after = await store.config();
  expect(after).toMatchObject({ mode: 'preview', paused: true, pairs: [{ local: 'a.tex', cloud: 'a.tex' }] });
  expect(after?.pairs[0]?.id).toBe(value.pairs[0]!.id);
  expect(after?.pairs[0]?.draftId).toBeTruthy();
  expect(after?.generation).not.toBe(value.generation);
  expect(after?.pending).toBeUndefined();
  expect(after?.pairs[0]).not.toHaveProperty('base');
  expect(after?.pairs[0]).not.toHaveProperty('hold');
  const archived = await readdir(join(store.dir, 'released-bindings'));
  expect(archived).toHaveLength(1);
  expect(await readFile(join(store.dir, 'released-bindings', archived[0]!), 'utf8')).toBe(before);
  expect(await readFile(join(store.dir, 'history', 'saved'), 'utf8')).toBe('backup');
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local source');
  expect(await browserResetId(home, root, CLOUD, project)).toBeTruthy();
  const saved: BackupEntry = { key: 'git/history', kind: 'git', project, root, site: CLOUD,
    time: 1, size: 1, pinned: false, operation: '待核验', revision: 'r',
    files: [{ pairId: value.pairs[0]!.id, local: 'a.tex', remote: 'a.tex',
      beforeLocal: 'before', beforeRemote: 'remote', target: 'target' }] };
  expect(backupGitPair(saved, 0, after!, root).pair.id).toBe(value.pairs[0]!.id);
  await expect(assertNoPending(home, root)).resolves.toBeUndefined();
});

test('an uncertain single file can be archived while preserving every existing unrelated mapping', async () => {
  const { home, root } = await setup();
  const otherConfig = new ConfigStore(home, root, other, SITE);
  const old = await otherConfig.save(undefined, [{ local: 'a.tex', path: 'a.tex', documentId }], [], 'auto');
  await browserPending(home, root);
  const entry = (await inspectBindings(home)).bindings.find((b) => b.synthetic)!;
  await archiveForSwitch(home, entry);
  expect(await otherConfig.load()).toEqual(old);
  expect((await inspectBindings(home)).bindings).toHaveLength(1);
  await expect(assertNoPending(home, root)).resolves.toBeUndefined();
});

test('another pending project in the same folder blocks archiving without changing either record', async () => {
  const { home, root } = await setup();
  await browserPending(home, root);
  const { store } = await gitPending(home, root, other);
  const beforeBrowser = await readFile(join(browserDir(home, root), 'pending.json'), 'utf8');
  const beforeGit = await readFile(join(store.dir, 'binding.json'), 'utf8');
  const entries = (await inspectBindings(home)).bindings;
  for (const entry of entries)
    await expect(archiveForSwitch(home, entry)).rejects.toThrow(/其他待核验/);
  expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toBe(beforeBrowser);
  expect(await readFile(join(store.dir, 'binding.json'), 'utf8')).toBe(beforeGit);
});

test('stale confirmation and active writers cannot archive a newer browser operation', async () => {
  const { home, root } = await setup();
  await browserPending(home, root);
  const entry = (await inspectBindings(home)).bindings[0]!;
  await withLock(projectGuardDir(home, SITE, project), async () => {
    await expect(archiveForSwitch(home, entry)).rejects.toThrow(/另一个任务/);
  });
  await withLock(browserDir(home, root), async () => {
    await expect(archiveForSwitch(home, entry)).rejects.toThrow(/另一个任务/);
  });
  const changed = await browserPending(home, root, SITE, other);
  await expect(archiveForSwitch(home, entry)).rejects.toThrow(/变化|无效/);
  expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toBe(changed);
});

test('a project with only another project’s pending operation cannot be selected for archival', async () => {
  const { home, root } = await setup();
  const config = new ConfigStore(home, root, other, SITE);
  const old = await config.save(undefined, [], [], 'auto');
  const raw = await browserPending(home, root);
  const unrelated = (await inspectBindings(home)).bindings.find((b) => b.projectId === other)!;
  expect(unrelated.pending).toBe(true);
  expect(unrelated.pendingSummary).toBeUndefined();
  await expect(archiveForSwitch(home, unrelated)).rejects.toThrow(/变化|无效/);
  expect(await config.load()).toEqual(old);
  expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toBe(raw);
});

test('forcing preview changes Git draft identity even when no old base exists and refuses a pending job', async () => {
  const { home, root } = await setup();
  const { store, value } = await gitPending(home, root);
  expect(() => previewGitBinding(value)).toThrow(/待核验/);
  const withoutPending = { ...value, pending: undefined, pairs: [pair('a.tex', 'a.tex')] };
  const preview = previewGitBinding(withoutPending);
  expect(preview.pairs[0]!.id).toBe(withoutPending.pairs[0]!.id);
  expect(preview.pairs[0]!.draftId).toBeTruthy();
  const text = decode(Buffer.from('same source'));
  expect(fingerprint(preview.pairs[0]!, text, text)).not.toBe(fingerprint(withoutPending.pairs[0]!, text, text));
  expect(preview.pairs[0]).toMatchObject({ local: 'a.tex', cloud: 'a.tex' });
  expect(preview).toMatchObject({ mode: 'preview', paused: true });
  expect((await store.config())?.pending).toBeDefined();
});

test('preview marker names the actual source project and consumption removes its identity', async () => {
  const { home, root } = await setup();
  await browserPending(home, root, CLOUD, project);
  await archiveForSwitch(home, (await inspectBindings(home)).bindings[0]!);
  const id = await gitResetId(home, root);
  expect(await gitResetMatches(home, root, CLOUD, project)).toBe(true);
  expect(await gitResetMatches(home, root, CLOUD, other)).toBe(false);
  expect(await gitResetMatches(home, root, SITE, project)).toBe(false);
  await withLock(browserDir(home, root), () => consumeGitResetId(home, root, id));
  expect(await gitResetMatches(home, root, CLOUD, project)).toBe(false);
});

test('a legacy root-wide marker cannot identify an old paused project as the new target', async () => {
  const { home, root } = await setup();
  const dir = browserDir(home, root);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'reset.json'), serialize({ id, projects: {} }));
  expect(await gitResetId(home, root)).toBe(id);
  expect(await gitResetMatches(home, root, CLOUD, project)).toBe(false);
});

test('a confirmed clean browser switch rotates the target basis only and retains both saved pairings', async () => {
  const { home, root } = await setup();
  const config = new ConfigStore(home, root, project, CLOUD);
  const original = await config.save(undefined, [{ local: 'a.tex', path: 'a.tex', documentId }], [], 'auto');
  const otherConfig = new ConfigStore(home, root, other, SITE);
  await otherConfig.save(undefined, [], [], 'preview');
  const store = new Store(home, project), git = binding(project, root);
  git.paused = true;
  git.pairs = [pair('a.tex', 'a.tex')];
  await mkdir(store.dir, { recursive: true });
  await store.save(git);
  const beforeGit = await readFile(join(store.dir, 'binding.json'), 'utf8');
  expect(await browserResetId(home, root, CLOUD, project)).toBe('');
  await markBrowserSwitch(home, root, CLOUD, project);
  const first = await browserResetId(home, root, CLOUD, project);
  expect(first).toBeTruthy();
  expect(await browserResetId(home, root, SITE, other)).toBe('');
  expect(await config.load()).toEqual(original);
  expect(await readFile(join(store.dir, 'binding.json'), 'utf8')).toBe(beforeGit);
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local source');
  await markBrowserSwitch(home, root, CLOUD, project);
  expect(await browserResetId(home, root, CLOUD, project)).not.toBe(first);
});

test('clean browser switch refuses a pending operation or active writer before changing markers', async () => {
  const { home, root } = await setup();
  const raw = await browserPending(home, root, SITE, other);
  await expect(markBrowserSwitch(home, root, CLOUD, project)).rejects.toThrow(/待核验/);
  expect(await browserResetId(home, root, CLOUD, project)).toBe('');
  expect(await readFile(join(browserDir(home, root), 'pending.json'), 'utf8')).toBe(raw);
  await withLock(projectGuardDir(home, CLOUD, project), async () => {
    await expect(markBrowserSwitch(home, root, CLOUD, project)).rejects.toThrow(/另一个任务/);
  });
  expect(await browserResetId(home, root, CLOUD, project)).toBe('');
});

test('incomplete pending reports only checked identity, never permitting archival or switching', async () => {
  const { home, root } = await setup();
  const dir = browserDir(home, root), path = join(dir, 'pending.json');
  await mkdir(dir, { recursive: true });
  const incomplete = serialize({ site: CLOUD, root, page: { projectId: project } });
  await writeFile(path, incomplete);
  let inspected = await inspectBindings(home);
  expect(inspected.problems[0]).toContain(root);
  expect(inspected.problems[0]).toContain(project);
  expect(inspected.bindings).toEqual([]);
  await expect(markBrowserSwitch(home, root, CLOUD, project)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(incomplete);
  await writeFile(path, incomplete.replace('version', 'tampered'));
  inspected = await inspectBindings(home);
  expect(inspected.problems[0]).not.toContain(root);
  expect(inspected.problems[0]).not.toContain(project);
});

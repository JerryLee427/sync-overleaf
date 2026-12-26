import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLOUD, SITE } from '../../src/browser/protocol';
import {
  assertNoPending,
  browserRevision,
  inspectBindings,
  listBindings,
  releaseBinding,
  releaseBindingPrelocked,
  withBindingIndex,
  withBindingRoots,
  withReleaseBindingLocks,
} from '../src/bindings';
import { ConfigStore } from '../src/browser/mappings';
import { binding, browserDir, pair, serialize, Store, withLock } from '../src/store';

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});
const a = '1'.repeat(24),
  b = '2'.repeat(24),
  doc = '3'.repeat(24);
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bindings-')));
  temporary.push(root);
  const home = join(root, 'storage'),
    local = join(root, 'paper'),
    other = join(root, 'other');
  await mkdir(local);
  await mkdir(other);
  const store = new Store(home, a);
  await mkdir(store.dir, { recursive: true });
  const git = binding(a, local);
  git.mode = 'receive';
  git.paused = true;
  git.branch = 'main';
  git.pairs = [pair('a.tex', 'z.tex')];
  await store.save(git);
  const platform = new ConfigStore(home, local, b, SITE);
  const config = await platform.save(
    undefined,
    [{ local: 'a.tex', path: 'x.tex', documentId: doc }],
    ['skip.tex'],
    'preview',
  );
  return { root, home, local, other, store, git, platform, config };
}
test('enumerates metadata by site and workspace without draft text and binds revision to record bytes', async () => {
  const { home, local, other } = await setup();
  await new ConfigStore(home, other, b, CLOUD).save(undefined, [], [], 'auto');
  const all = await listBindings(home);
  expect(all).toHaveLength(3);
  const git = all.find((x) => x.kind === 'git')!;
  expect(git).toMatchObject({
    site: CLOUD,
    projectId: a,
    root: local,
    mode: 'receive',
    paused: true,
    branch: 'main',
    pairs: [{ local: 'a.tex', path: 'z.tex' }],
  });
  const browser = all.find((x) => x.kind === 'browser' && x.root === local)!;
  expect(browser).toMatchObject({
    site: SITE,
    projectId: b,
    pairs: [{ local: 'a.tex', path: 'x.tex', documentId: doc }],
    excluded: ['skip.tex'],
  });
  expect(browser.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(await browserRevision(home, local, SITE, b)).toBe(browser.revision);
  expect(await browserRevision(home, other, SITE, b)).toBe('');
  expect(JSON.stringify(all)).not.toMatch(/beforeLocal|beforeRemote|target|token|secret/);
});
test('releasing either binding archives only its exact record, leaves backups and stale identities fail', async () => {
  const { home, local, store, platform, config } = await setup();
  const old = (await listBindings(home)).find((x) => x.kind === 'browser')!;
  await platform.save(config, [], [], 'auto');
  await expect(releaseBinding(home, old)).rejects.toThrow(/变化|无效/);
  const fresh = (await listBindings(home)).find((x) => x.kind === 'browser')!;
  const base = browserDir(home, local);
  await writeFile(join(base, 'example.verified'), 'retained');
  await releaseBinding(home, fresh);
  expect(await browserRevision(home, local, SITE, b)).toBe('');
  expect(await readFile(join(base, 'example.verified'), 'utf8')).toBe('retained');
  const dir = join(base, 'project-' + (await import('../src/local')).sha(JSON.stringify([SITE, b])));
  expect(await readdir(join(dir, 'released-bindings'))).toHaveLength(1);
  const git = (await listBindings(home)).find((x) => x.kind === 'git')!;
  await mkdir(join(store.dir, 'history'), { recursive: true });
  await writeFile(join(store.dir, 'history', 'saved'), 'backup');
  await releaseBinding(home, git);
  expect(await store.config()).toBeUndefined();
  expect(await readFile(join(store.dir, 'history', 'saved'), 'utf8')).toBe('backup');
  expect(await readdir(join(store.dir, 'released-bindings'))).toHaveLength(1);
  expect(await listBindings(home)).toEqual([]);
});
test('browser and Git pending operations block all release in the affected workspace', async () => {
  const { home, local, store, git } = await setup();
  const entry = (await listBindings(home))[0]!;
  const pendingFile = join(browserDir(home, local), 'pending.json');
  await writeFile(pendingFile, 'uncertain');
  expect((await listBindings(home)).every((x) => x.pending)).toBe(true);
  await expect(assertNoPending(home, local)).rejects.toThrow(/待核验/);
  await expect(releaseBinding(home, entry)).rejects.toThrow(/待核验/);
  await rm(pendingFile);
  const p = git.pairs[0]!;
  git.pending = {
    id: 'x',
    time: 1,
    head: 'x',
    mode: 'preview',
    manual: true,
    steps: [
      {
        id: p.id,
        local: p.local,
        cloud: p.cloud,
        beforeLocal: '',
        beforeRemote: '',
        target: '',
      },
    ],
  };
  await store.save(git);
  expect((await listBindings(home)).every((x) => x.pending)).toBe(true);
  await expect(assertNoPending(home, local)).rejects.toThrow(/待核验/);
  const browser = (await listBindings(home)).find((x) => x.kind === 'browser')!;
  await expect(releaseBinding(home, browser)).rejects.toThrow(/待核验/);
});
test('multiple roots lock consistently and preserve existing locks during failed acquisition', async () => {
  const { home, local, other } = await setup();
  await withBindingRoots(home, [other, local, other], async () => {
    await expect(withBindingRoots(home, [local], async () => {})).rejects.toThrow(/另一个任务/);
    await expect(withBindingRoots(home, [other], async () => {})).rejects.toThrow(/另一个任务/);
  });
  await withLock(browserDir(home, other), async () => {
    await expect(withBindingRoots(home, [local, other], async () => {})).rejects.toThrow(/另一个任务/);
  });
  await withBindingRoots(home, [local, other], async () => {});
});
test('global binding mutation lock excludes a concurrent release and is released on failure', async () => {
  const { home } = await setup();
  const entry = (await listBindings(home)).find((x) => x.kind === 'browser')!;
  await withBindingIndex(home, async () => {
    await expect(releaseBinding(home, entry)).rejects.toThrow(/另一个任务/);
    expect(await browserRevision(home, entry.root, entry.site, entry.projectId)).toBe(entry.revision);
  });
  await releaseBinding(home, entry);
  expect(await browserRevision(home, entry.root, entry.site, entry.projectId)).toBe('');
});
test('prelocked archive rollback preserves both records on a normal failure and expires with locks', async () => {
  const { home, local } = await setup();
  const items = await listBindings(home);
  let restoreAfter: (() => Promise<void>) | undefined;
  await withBindingIndex(home, () =>
    withBindingRoots(home, [local], () =>
      withReleaseBindingLocks(home, items, async () => {
        const restore = await releaseBindingPrelocked(home, items[0]!);
        restoreAfter = restore;
        expect(await listBindings(home)).toHaveLength(1);
        await restore();
        expect(await listBindings(home)).toHaveLength(2);
      }),
    ),
  );
  await expect(restoreAfter!()).rejects.toThrow(/变化|无效/);
  await expect(releaseBindingPrelocked(home, items[0]!)).rejects.toThrow(/变化|无效/);
});
test('rollback never overwrites a record created after archival', async () => {
  const { home, local, store } = await setup();
  const item = (await listBindings(home)).find((binding) => binding.kind === 'git')!;
  await withBindingIndex(home, () =>
    withBindingRoots(home, [local], () =>
      withReleaseBindingLocks(home, [item], async () => {
        const restore = await releaseBindingPrelocked(home, item);
        const file = join(store.dir, 'binding.json');
        await writeFile(file, 'another writer');
        await expect(restore()).rejects.toThrow(/变化|无效/);
        expect(await readFile(file, 'utf8')).toBe('another writer');
      }),
    ),
  );
});
test('invalid identity and corrupted records do not permit release', async () => {
  const { home } = await setup();
  const entry = (await listBindings(home)).find((x) => x.kind === 'browser')!;
  await expect(releaseBinding(home, { ...entry, root: '../escape' })).rejects.toThrow();
  await expect(browserRevision(home, entry.root, 'https://bad.example/path', b)).rejects.toThrow();
  const dir = join(
    browserDir(home, entry.root),
    'project-' + (await import('../src/local')).sha(JSON.stringify([entry.site, b])),
  );
  await writeFile(
    join(dir, 'files.json'),
    serialize({
      site: entry.site,
      projectId: b,
      root: '/different',
      revision: 'x',
    }),
  );
  await expect(listBindings(home)).rejects.toThrow();
  const view = await inspectBindings(home);
  expect(view.problems).toHaveLength(1);
  expect(view.bindings).toHaveLength(1);
  expect(view.bindings[0]!.kind).toBe('git');
  await expect(releaseBinding(home, entry)).rejects.toThrow();
  await expect(releaseBinding(home, view.bindings[0]!)).rejects.toThrow();
});
test('old valid HTTPS site records remain visible and removable after the configured site changes', async () => {
  const { home, other } = await setup();
  const site = 'https://former.example.net';
  const dir = join(
    browserDir(home, other),
    'project-' + (await import('../src/local')).sha(JSON.stringify([site, b])),
  );
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'files.json'),
    serialize({
      site,
      projectId: b,
      root: other,
      revision: '12345678-1234-1234-1234-123456789abc',
      mode: 'preview',
      pairs: [],
      excluded: [],
    }),
  );
  const old = (await listBindings(home)).find((x) => x.site === site)!;
  expect(old).toBeTruthy();
  await rm(other, { recursive: true, force: true });
  await releaseBinding(home, old);
  expect(await browserRevision(home, other, site, b)).toBe('');
});

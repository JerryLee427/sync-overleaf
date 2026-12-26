import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLOUD } from '../../src/browser/protocol';
import { assetSession } from '../src/assets/session';
import { ConfigStore } from '../src/browser/mappings';
import { binding, browserDir, pair, Store, withLock } from '../src/store';

const documents = vi.hoisted(() => [] as { uri: {scheme: string; fsPath: string}; isDirty: boolean }[]);
vi.mock('vscode', () => ({ workspace: { textDocuments: documents } }));
let tmp = '';
afterEach(async () => { if (tmp) await rm(tmp, { recursive: true, force: true }); });

test('transfer protects all recorded pairs and locks only affected workspaces', async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'asset-session-')));
  const home = join(tmp, 'data'), a = join(tmp, 'a'), b = join(tmp, 'b'), c = join(tmp, 'c'), d = join(tmp, 'd');
  await Promise.all([a, b, c, d].map((path) => mkdir(path)));
  const alias = join(tmp, 'alias');
  await symlink(b, alias);
  const ids = ['1', '2', '3'].map((v) => v.repeat(24));
  const sa = new Store(home, ids[0]!);
  for (const [root, id] of [[a, ids[0]!], [alias, ids[1]!], [c, ids[2]!] ] as const) {
    const s = new Store(home, id), item = binding(id, root);
    item.pairs = [pair('paper.tex', 'main.tex')];
    await s.withLock(() => s.save(item));
  }
  const cloudCopy = new ConfigStore(home, d, ids[0]!, CLOUD);
  await cloudCopy.save(undefined, [{ local: 'thesis.tex', path: 'other.tex', documentId: '4'.repeat(24) }], [], 'preview');
  const session = assetSession({
    home, root: a, kind: 'git', site: CLOUD, projectId: ids[0]!, gitDir: sa.dir,
    remote: { list: async () => ({files: [], folders: []}), read: async () => Buffer.alloc(0), write: async () => {} },
    verify: async () => {},
  });
  const paths = await session.protectedPaths();
  documents.push({ uri: { scheme: 'file', fsPath: join(alias, 'new.tex') }, isDirty: true });
  expect(session.dirty(join(b, 'new.tex'))).toBe(true);
  documents.length = 0;
  expect(paths.local).toEqual(expect.arrayContaining([join(a, 'paper.tex'), join(b, 'paper.tex'), join(c, 'paper.tex'), join(d, 'thesis.tex')]));
  expect(paths.remote).toEqual(expect.arrayContaining(['main.tex', 'other.tex']));
  await session.withWriteLock(async () => {
    await expect(withLock(browserDir(home, a), async () => {})).rejects.toThrow(/另一个任务/);
    await expect(withLock(browserDir(home, alias), async () => {})).rejects.toThrow(/另一个任务/);
    await expect(withLock(browserDir(home, d), async () => {})).rejects.toThrow(/另一个任务/);
    await expect(withLock(browserDir(home, c), async () => 'free')).resolves.toBe('free');
    await expect(sa.withLock(async () => {})).rejects.toThrow(/另一个任务/);
  }, join(b, 'output.pdf'));
  await expect(sa.withLock(async () => 'released')).resolves.toBe('released');
});

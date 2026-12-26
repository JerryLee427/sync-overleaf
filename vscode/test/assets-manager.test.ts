import { afterEach, expect, test } from 'vitest';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AssetManager } from '../src/assets/manager';
import { AssetHistory } from '../src/assets/history';
import { UncertainWrite, type AssetRemote, type AssetSession } from '../src/assets/types';

const tmp: string[] = [];
afterEach(async () => { for (const path of tmp.splice(0)) await rm(path, { recursive: true, force: true }); });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function fixture() {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'overleaf-assets-')); tmp.push(base);
  const home = join(base, 'home'), root = join(base, 'project'); await mkdir(home); await mkdir(root);
  const data = new Map<string, Buffer>();
  const denied = new Set<string>();
  let uncertain = false;
  let failListing = false;
  const writes: string[] = [];
  const remote: AssetRemote = {
    async list() {
      if (failListing) { failListing = false; throw Error('网络不可用。'); }
      const folders = new Set<string>();
      for (const path of data.keys()) {
        const bits = path.split('/'); bits.pop(); let dir = '';
        for (const bit of bits) { dir = dir ? dir + '/' + bit : bit; folders.add(dir); }
      }
      return { files: [...data].map(([path, bytes]) => ({ path, size: bytes.length, version: hash(bytes) })), folders: [...folders] };
    },
    async read(path, version) { const bytes = data.get(path); if (!bytes || hash(bytes) !== version) throw Error('stale'); return Buffer.from(bytes); },
    async write(path, bytes, expected) {
      writes.push(path);
      if (denied.has(path)) throw Error('平台拒绝该文件。');
      const before = data.get(path); if ((before ? hash(before) : null) !== expected) throw Error('stale');
      data.set(path, Buffer.from(bytes));
      if (uncertain) { uncertain = false; throw new UncertainWrite('connection lost'); }
    },
  };
  const session: AssetSession = { home, root, kind: 'git', site: 'https://www.overleaf.com', projectId: '1'.repeat(24), remote,
    current: async () => {}, dirty: () => false, protectedPaths: async () => ({ local: [], remote: [] }),
    withWriteLock: async fn => fn() };
  return { base, home, root, data, denied, writes, session, manager: new AssetManager(session),
    uncertain: () => { uncertain = true; }, failNextListing: () => { failListing = true; } };
}

test('file selection detects same target, rename is scoped to destination and backup preserves old bytes', async () => {
  const f = await fixture(), a = join(f.base, 'a'), b = join(f.base, 'b'); await mkdir(a); await mkdir(b);
  await writeFile(join(a, 'result.pdf'), 'first'); await writeFile(join(b, 'result.pdf'), 'second');
  f.data.set('result.pdf', Buffer.from('old'));
  const selection = await f.manager.scanLocal([join(a, 'result.pdf'), join(b, 'result.pdf')], 'files');
  const plan = await f.manager.plan('upload', selection, '');
  expect(plan.items.map(x => x.status)).toEqual(['conflict', 'conflict']);
  await f.manager.decide(plan, plan.items[1]!.id, 'rename', 'appendix.pdf');
  expect(plan.items[0]!.status).toBe('conflict');
  expect(plan.items[1]!.status).toBe('pending');
  await f.manager.decide(plan, plan.items[0]!.id, 'replace');
  const result = await f.manager.execute(plan, { backup: true });
  expect(result.items.map(x => x.status)).toEqual(['success', 'success']);
  expect(f.data.get('result.pdf')?.toString()).toBe('first');
  expect(f.data.get('appendix.pdf')?.toString()).toBe('second');
  expect((await readFile(join(b, 'result.pdf'))).toString()).toBe('second');
  const history = new AssetHistory(f.home), backups = await history.listBackups();
  expect(backups).toHaveLength(1);
  expect((await history.getBackup(backups[0]!.id)).bytes.toString()).toBe('old');
});

test('changed source with identical length is rejected before any write', async () => {
  const f = await fixture(), path = join(f.base, 'plot.png'); await writeFile(path, '1234');
  const selection = await f.manager.scanLocal([path], 'files');
  const plan = await f.manager.plan('upload', selection, '');
  await writeFile(path, '5678');
  const result = await f.manager.execute(plan, { backup: false });
  expect(result.items[0]!.status).toBe('failed');
  expect(result.items[0]!.message).toMatch(/来源文件已变化/);
  expect(f.data.size).toBe(0);
});

test('unconfirmed write is recorded, stops the batch and verifies without replaying', async () => {
  const f = await fixture(), a = join(f.base, 'a.png'), b = join(f.base, 'b.png');
  await writeFile(a, 'a'); await writeFile(b, 'b');
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([a, b], 'files'), '');
  f.uncertain();
  const result = await f.manager.execute(plan, { backup: false });
  expect(result.items[0]!.status).toBe('uncertain'); expect(result.items[1]!.status).toBe('pending');
  expect(f.data.has('a.png')).toBe(true); expect(f.data.has('b.png')).toBe(false);
  const pending = await f.manager.listUncertain(); expect(pending).toHaveLength(1);
  expect(result.items[0]!.receiptId).toBe(pending[0]!.id);
  const switched = new AssetManager({ ...f.session, kind: 'browser' });
  expect(await switched.verify(pending[0]!.id)).toMatchObject({ status: 'success' });
  expect(await f.manager.listUncertain()).toHaveLength(0);
});

test('folder defaults, target protections and independent failures are preserved on download', async () => {
  const f = await fixture(), target = join(f.base, 'downloads'); await mkdir(target);
  f.data.set('figures/a.png', Buffer.from('image')); f.data.set('figures/data.csv', Buffer.from('data'));
  await mkdir(join(target, 'figures')); await writeFile(join(target, 'figures', 'a.png'), 'existing');
  f.session.protectedPaths = async () => ({ local: [join(target, 'figures', 'a.png')], remote: [] });
  const plan = await f.manager.plan('download', { mode: 'folder', paths: ['figures'] }, target);
  const image = plan.items.find(x => x.source.endsWith('a.png'))!, csv = plan.items.find(x => x.source.endsWith('data.csv'))!;
  expect(image.status).toBe('protected'); expect(csv.selected).toBe(false);
  await f.manager.decide(plan, csv.id, 'include');
  await f.manager.execute(plan, { backup: false });
  expect((await readFile(join(target, 'figures', 'a.png'))).toString()).toBe('existing');
  expect((await readFile(join(target, 'figures', 'data.csv'))).toString()).toBe('data');
});

test('known remote rejection stays failed, is not silently retried and does not block another file', async () => {
  const f = await fixture(), a = join(f.base, 'a.key'), b = join(f.base, 'b.png');
  await writeFile(a, 'a'); await writeFile(b, 'b');
  f.denied.add('a.key');
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([a, b], 'files'), '');
  await f.manager.execute(plan, { backup: false });
  expect(plan.items.map(item => item.status)).toEqual(['failed', 'success']);
  expect(plan.items[0]!.selected).toBe(false);
  expect(f.data.get('b.png')?.toString()).toBe('b');
  expect(await f.manager.listUncertain()).toHaveLength(0);
  f.denied.clear();
  await f.manager.execute(plan, { backup: false });
  expect(f.data.has('a.key')).toBe(false);
  await f.manager.decide(plan, plan.items[0]!.id, 'include');
  await f.manager.execute(plan, { backup: false });
  expect(f.data.get('a.key')?.toString()).toBe('a');
});

test('an invalid download target is isolated to its file', async () => {
  const f = await fixture(), dest = join(f.base, 'dest'); await mkdir(dest);
  f.data.set('a.png', Buffer.from('a')); f.data.set('b.png', Buffer.from('b'));
  await mkdir(join(dest, 'a.png'));
  const plan = await f.manager.plan('download', { mode: 'files', paths: ['a.png', 'b.png'] }, dest);
  expect(plan.items.map(item => item.status)).toEqual(['failed', 'pending']);
  await f.manager.execute(plan, { backup: false });
  expect((await readFile(join(dest, 'b.png'))).toString()).toBe('b');
});

test('a collaborator changing the target after confirmation prevents overwrite', async () => {
  const f = await fixture(), local = join(f.base, 'chart.png');
  await writeFile(local, 'local'); f.data.set('chart.png', Buffer.from('old'));
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([local], 'files'), '');
  await f.manager.decide(plan, plan.items[0]!.id, 'replace');
  f.data.set('chart.png', Buffer.from('changed by collaborator'));
  await f.manager.execute(plan, { backup: true });
  expect(plan.items[0]!.status).toBe('failed');
  expect(plan.items[0]!.message).toMatch(/目标文件已变化/);
  expect(f.data.get('chart.png')?.toString()).toBe('changed by collaborator');
  expect(await new AssetHistory(f.home).listBackups()).toHaveLength(0);
});

test('a different connection cannot write the same target while a result is unknown', async () => {
  const f = await fixture(), local = join(f.base, 'chart.png'); await writeFile(local, 'target');
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([local], 'files'), '');
  await new AssetHistory(f.home).prepare({ kind: 'browser', site: f.session.site, projectId: f.session.projectId,
    root: f.root, direction: 'upload', local, remote: 'chart.png', beforeHash: null, targetHash: hash(Buffer.from('other')) });
  await f.manager.execute(plan, { backup: false });
  expect(plan.items[0]!.status).toBe('failed');
  expect(plan.items[0]!.message).toMatch(/待核验/);
  expect(f.data.has('chart.png')).toBe(false);
});

test('download cannot target plugin internal storage, including through an ancestor directory', async () => {
  const f = await fixture();
  f.data.set('home/data.pdf', Buffer.from('private'));
  await expect(f.manager.plan('download', { mode: 'files', paths: ['home/data.pdf'] }, f.home))
    .rejects.toThrow(/插件内部存储/);
  await expect(f.manager.plan('download', { mode: 'folder', paths: ['home'] }, f.base))
    .rejects.toThrow(/插件内部存储/);
});

test('restoring a backup checks the destination again after user confirmation', async () => {
  const f = await fixture(), local = join(f.base, 'chart.png');
  f.data.set('chart.png', Buffer.from('current'));
  const preview = await f.manager.previewRestore({ direction: 'upload', local, remote: 'chart.png', bytes: Buffer.from('backup') });
  f.data.set('chart.png', Buffer.from('changed later'));
  await expect(f.manager.restore(preview)).rejects.toThrow(/目标文件已变化/);
  expect(f.data.get('chart.png')?.toString()).toBe('changed later');
  expect(await f.manager.listUncertain()).toHaveLength(0);
});

test('completed or uncertain items retain their status if another item is renamed to their target', async () => {
  for (const uncertain of [false, true]) {
    const f = await fixture(), a = join(f.base, 'a.png'), b = join(f.base, 'b.png');
    await writeFile(a, 'a'); await writeFile(b, 'b');
    const plan = await f.manager.plan('upload', await f.manager.scanLocal([a, b], 'files'), '');
    if (!uncertain) await f.manager.decide(plan, plan.items[1]!.id, 'skip');
    else f.uncertain();
    await f.manager.execute(plan, { backup: false });
    const status = uncertain ? 'uncertain' : 'success', receipt = plan.items[0]!.receiptId;
    expect(plan.items[0]!.status).toBe(status);
    await f.manager.decide(plan, plan.items[1]!.id, 'rename', 'a.png');
    expect(plan.items[0]!.status).toBe(status);
    expect(plan.items[0]!.receiptId).toBe(receipt);
    expect(plan.items[1]).toMatchObject({ status: 'conflict', conflict: 'batch', action: 'skip' });
    await expect(f.manager.execute(plan, { backup: false })).rejects.toThrow(/同名/);
    expect(f.writes).toEqual(['a.png']);
    expect(f.data.get('a.png')?.toString()).toBe('a');
  }
});

test('rename invalidates an approved overwrite before any remote listing can fail', async () => {
  const f = await fixture(), local = join(f.base, 'a.png'); await writeFile(local, 'replacement');
  f.data.set('a.png', Buffer.from('old')); f.data.set('b.png', Buffer.from('other old'));
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([local], 'files'), '');
  await f.manager.decide(plan, plan.items[0]!.id, 'replace');
  expect(plan.items[0]!.action).toBe('replace');
  f.failNextListing();
  await expect(f.manager.decide(plan, plan.items[0]!.id, 'rename', 'b.png')).rejects.toThrow(/网络/);
  expect(plan.items[0]).toMatchObject({ target: 'b.png', action: 'skip', status: 'conflict' });
  await expect(f.manager.execute(plan, { backup: false })).rejects.toThrow(/同名/);
  expect(f.writes).toEqual([]); expect(f.data.get('b.png')?.toString()).toBe('other old');
});

test('changed target at the time of choosing replace requires a new explicit selection', async () => {
  const f = await fixture(), local = join(f.base, 'a.png'); await writeFile(local, 'new');
  f.data.set('a.png', Buffer.from('old'));
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([local], 'files'), '');
  f.data.set('a.png', Buffer.from('changed'));
  await f.manager.decide(plan, plan.items[0]!.id, 'replace');
  expect(plan.items[0]).toMatchObject({ action: 'skip', status: 'conflict', conflict: 'existing' });
  expect(plan.items[0]!.message).toMatch(/再次选择覆盖/);
  await expect(f.manager.execute(plan, { backup: false })).rejects.toThrow(/同名/);
  expect(f.writes).toEqual([]);
  await f.manager.decide(plan, plan.items[0]!.id, 'replace');
  expect(plan.items[0]).toMatchObject({ action: 'replace', status: 'pending' });
  expect(f.writes).toEqual([]);
  await f.manager.execute(plan, { backup: false });
  expect(f.writes).toEqual(['a.png']); expect(f.data.get('a.png')?.toString()).toBe('new');
});

test('bulk skip touches only existing-target conflicts, without listing or changing same-batch duplicates', async () => {
  const f = await fixture(), a = join(f.base, 'a'), b = join(f.base, 'b');
  await mkdir(a); await mkdir(b);
  for (const path of [join(a, 'same.png'), join(b, 'same.png'), join(a, 'old.png'), join(a, 'new.png')])
    await writeFile(path, 'local');
  f.data.set('old.png', Buffer.from('old'));
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([
    join(a, 'same.png'), join(b, 'same.png'), join(a, 'old.png'), join(a, 'new.png'),
  ], 'files'), '');
  const batch = plan.items.filter(item => item.conflict === 'batch').map(item => ({ ...item }));
  const list = f.session.remote.list; let listings = 0, locks = 0;
  f.session.remote.list = async () => { listings++; return list(); };
  f.session.withWriteLock = async fn => { locks++; return fn(); };
  await f.manager.decideDuplicates(plan, 'skip');
  expect(listings).toBe(0); expect(locks).toBe(1);
  expect(plan.items.filter(item => item.conflict === 'batch')).toEqual(batch);
  expect(plan.items.find(item => item.target === 'old.png')).toMatchObject({ status: 'skipped', selected: false });
  expect(plan.items.find(item => item.target === 'new.png')).toMatchObject({ status: 'pending', action: 'transfer' });
  expect(f.writes).toEqual([]);
});

test.each(['upload', 'download'] as const)('bulk replace rechecks changes once in %s and does not write', async (direction) => {
  const f = await fixture(), dest = join(f.base, 'downloads'); await mkdir(dest);
  const a = join(f.base, 'a.png'), b = join(f.base, 'b.png'), c = join(f.base, 'c.png');
  await writeFile(a, 'local-a'); await writeFile(b, 'local-b'); await writeFile(c, 'local-c');
  f.data.set('a.png', Buffer.from('web-a')); f.data.set('b.png', Buffer.from('web-b')); f.data.set('c.png', Buffer.from('web-c'));
  let plan;
  if (direction === 'upload') {
    plan = await f.manager.plan(direction, await f.manager.scanLocal([a, b, c], 'files'), '');
    f.data.set('b.png', Buffer.from('web-c'));
    await writeFile(c, 'local-d');
  } else {
    await writeFile(join(dest, 'a.png'), 'old-a'); await writeFile(join(dest, 'b.png'), 'old-b'); await writeFile(join(dest, 'c.png'), 'old-c');
    plan = await f.manager.plan(direction, { mode: 'files', paths: ['a.png', 'b.png', 'c.png'] }, dest);
    await writeFile(join(dest, 'b.png'), 'old-c');
    f.data.set('c.png', Buffer.from('web-d'));
  }
  const list = f.session.remote.list; let listings = 0, locks = 0;
  f.session.remote.list = async () => { listings++; return list(); };
  f.session.withWriteLock = async fn => { locks++; return fn(); };
  await f.manager.decideDuplicates(plan, 'replace');
  expect(listings).toBe(1); expect(locks).toBe(1);
  expect(plan.items[0]).toMatchObject({ status: 'pending', action: 'replace' });
  expect(plan.items[1]).toMatchObject({ status: 'conflict', conflict: 'existing', action: 'skip' });
  expect(plan.items[1]!.message).toMatch(/再次选择覆盖/);
  expect(plan.items[2]).toMatchObject({ status: 'conflict', conflict: 'existing', action: 'skip' });
  expect(plan.items[2]!.message).toMatch(/再次选择覆盖/);
  expect(f.writes).toEqual([]);
  if (direction === 'download') expect((await readFile(join(dest, 'a.png'))).toString()).toBe('old-a');
});

test('cancelling a batch preserves completed files and leaves the rest unstarted', async () => {
  const f = await fixture(), a = join(f.base, 'a.png'), b = join(f.base, 'b.png');
  await writeFile(a, 'a'); await writeFile(b, 'b');
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([a, b], 'files'), '');
  const controller = new AbortController();
  const result = await f.manager.execute(plan, { backup: false, signal: controller.signal,
    onProgress: () => controller.abort() });
  expect(result.cancelled).toBe(true);
  expect(result.items.map(x => x.status)).toEqual(['success', 'pending']);
  expect(f.writes).toEqual(['a.png']); expect(f.data.has('b.png')).toBe(false);
});

test.skipIf(process.getuid?.() === 0)('an actual unwritable backup directory prevents replacement', async () => {
  const f = await fixture(), local = join(f.base, 'a.png'), historyDir = join(f.home, 'asset-history');
  await writeFile(local, 'new'); f.data.set('a.png', Buffer.from('original'));
  const plan = await f.manager.plan('upload', await f.manager.scanLocal([local], 'files'), '');
  await f.manager.decide(plan, plan.items[0]!.id, 'replace');
  await mkdir(historyDir); await chmod(historyDir, 0o500);
  try {
    await f.manager.execute(plan, { backup: true });
    expect(plan.items[0]!.status).toBe('failed');
    expect(plan.items[0]!.message).toMatch(/EACCES|EPERM/);
    expect(f.writes).toEqual([]); expect(f.data.get('a.png')?.toString()).toBe('original');
  } finally { await chmod(historyDir, 0o700); }
});

test('explicitly restoring a backup writes and verifies its original bytes', async () => {
  const f = await fixture(), local = join(f.base, 'document.pdf');
  await writeFile(local, 'current local'); f.data.set('document.pdf', Buffer.from('current remote'));
  const up = await f.manager.previewRestore({ direction: 'upload', local, remote: 'document.pdf', bytes: Buffer.from('remote backup') });
  await f.manager.restore(up);
  expect(f.data.get('document.pdf')?.toString()).toBe('remote backup');
  const down = await f.manager.previewRestore({ direction: 'download', local, remote: 'document.pdf', bytes: Buffer.from('local backup') });
  await f.manager.restore(down);
  expect((await readFile(local)).toString()).toBe('local backup');
  expect(await f.manager.listUncertain()).toHaveLength(0);
});

import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLOUD } from '../../src/browser/protocol';
import { AssetHistory, type TransferRecord } from '../src/assets/history';
import { sha } from '../src/local';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'asset-history-')); dirs.push(dir);
  const home = join(dir, 'history'), root = join(dir, 'paper'); await mkdir(root);
  const old = Buffer.from([0, 255, 216, 0, 128, 3]);
  const record: TransferRecord = { kind:'browser', site:CLOUD, projectId:'1'.repeat(24), root,
    direction:'upload', local:join(root, '图.png'), remote:'figures/图.png', beforeHash:sha(old), targetHash:sha('next') };
  return { dir, home, root, old, record, history:new AssetHistory(home) };
}

test('uncertain writes survive restart, retain exact raw bytes and cannot be deleted until verified', async () => {
  const { home, old, record, history } = await setup();
  const id = await history.prepare(record, old);
  expect(await readFile(join(home, 'asset-history', id + '.bin'))).toEqual(old);
  const reloaded = new AssetHistory(home), pending = await reloaded.listUncertain(record);
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ id, remote: record.remote, beforeHash: record.beforeHash, targetHash: record.targetHash });
  const item = (await reloaded.listBackups())[0]!;
  expect(item.protectedReason).toMatch('待核验');
  await expect(reloaded.deleteBackup(id, item.revision)).rejects.toThrow();
  await expect(reloaded.prepare(record, old)).rejects.toThrow('核验');
  await reloaded.resolve(id);
  expect(await reloaded.listUncertain(record)).toEqual([]);
  const saved = await reloaded.getBackup(id);
  expect(saved.bytes).toEqual(old);
  expect(saved.entry.protectedReason).toBeUndefined();
  await expect(reloaded.deleteBackup(id, item.revision)).rejects.toThrow();
  await reloaded.deleteBackup(id, saved.entry.revision);
  expect(await reloaded.listBackups()).toEqual([]);
});

test('no optional backup means no stored file, and invalid backup bytes stop before a receipt is written', async () => {
  const { home, record, history } = await setup();
  await expect(history.prepare(record, Buffer.from('wrong'))).rejects.toThrow();
  expect(await history.listAllUncertain()).toEqual([]);
  const id = await history.prepare(record);
  expect(await history.listBackups()).toEqual([]);
  await expect(readFile(join(home, 'asset-history', id + '.bin'))).rejects.toThrow();
  await history.settle(id, 'failed');
  expect(await history.listAllUncertain()).toEqual([]);
});

test('detects corruption and refuses to serve changed backup contents', async () => {
  const { home, old, record, history } = await setup();
  const id = await history.prepare(record, old);
  await history.resolve(id);
  const { revision } = (await history.listBackups())[0]!;
  await writeFile(join(home, 'asset-history', id + '.bin'), Buffer.from(old.map(x => x ^ 1)));
  await expect(history.getBackup(id)).rejects.toThrow();
  await expect(history.deleteBackup(id, revision)).rejects.toThrow();
  await expect(readFile(join(home, 'asset-history', id + '.bin'))).resolves.toHaveLength(old.length);
});

test('all pending records remain visible across project identities and direction changes', async () => {
  const { history, record } = await setup();
  const one = await history.prepare(record);
  const other = { ...record, kind: 'git' as const, projectId: '2'.repeat(24), direction:'download' as const };
  const two = await history.prepare(other);
  expect((await history.listAllUncertain()).map(x => x.id).sort()).toEqual([one, two].sort());
  expect((await history.listUncertain(record)).map(x => x.id)).toEqual([one]);
  await history.resolve(one); await history.resolve(two);
});

test('a pending write protects earlier backups at the same target across connection methods', async () => {
  const { history, record, old } = await setup();
  const first = await history.prepare(record, old); await history.resolve(first);
  const revision = (await history.getBackup(first)).entry.revision;
  const second = await history.prepare({ ...record, kind: 'git' });
  const listed = (await history.listBackups()).find(x => x.id === first)!;
  expect(listed.protectedReason).toMatch('待核验');
  await expect(history.deleteBackup(first, revision)).rejects.toThrow('待核验');
  await expect(history.prepare(record)).rejects.toThrow('核验');
  await history.resolve(second);
  const safe = await history.getBackup(first);
  expect(safe.entry.protectedReason).toBeUndefined();
  await history.deleteBackup(first, safe.entry.revision);
});

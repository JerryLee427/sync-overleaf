import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CLOUD } from '../../src/browser/protocol';
import { AssetHistory } from '../src/assets/history';
import { inspectBackupDestination, writeBackupDestination } from '../src/assets/export-backup';
import { sha } from '../src/local';
import { binding, pair, Store } from '../src/store';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'overleaf-export-')); dirs.push(dir);
  const home = join(dir, 'history'), root = join(dir, 'paper'); await mkdir(root);
  const store = new Store(home, '1'.repeat(24)), b = binding(store.id, root);
  b.pairs = [pair('main.tex', 'renamed.tex')]; await mkdir(store.dir, {recursive:true}); await store.save(b);
  return { home, root };
}
const clean = () => false;

test('export cannot overwrite a text pairing even from another workspace', async () => {
  const { home, root } = await setup(), file = join(root, 'main.tex');
  await writeFile(file, 'original');
  const target = await inspectBackupDestination(file, clean);
  await expect(writeBackupDestination(home, target, Buffer.from('backup'), clean)).rejects.toThrow('文本同步');
  expect(await readFile(file, 'utf8')).toBe('original');
});

test('pending destination and unsaved editors block backup exports', async () => {
  const { home, root } = await setup(), file = join(root, 'plot.png');
  await expect(inspectBackupDestination(file, () => true)).rejects.toThrow('未保存');
  const history = new AssetHistory(home);
  const id = await history.prepare({kind:'browser',site:CLOUD,projectId:'1'.repeat(24),root,
    direction:'download',local:file,remote:'plot.png',beforeHash:null,targetHash:sha('future')});
  const target = await inspectBackupDestination(file, clean);
  await expect(writeBackupDestination(home, target, Buffer.from('backup'), clean)).rejects.toThrow('待核验');
  await history.resolve(id);
  await writeBackupDestination(home, target, Buffer.from('backup'), clean);
  expect(await readFile(file, 'utf8')).toBe('backup');
});

test('export rechecks file after confirmation and refuses a changed destination', async () => {
  const { home, root } = await setup(), file = join(root, 'plot.png');
  await writeFile(file, 'old'); const target = await inspectBackupDestination(file, clean);
  await writeFile(file, 'newer');
  await expect(writeBackupDestination(home, target, Buffer.from('backup'), clean)).rejects.toThrow('变化');
  expect(await readFile(file, 'utf8')).toBe('newer');
});

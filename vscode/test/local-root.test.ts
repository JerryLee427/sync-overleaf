import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Remote, Snapshot } from '../src/git';
import { exportSources, localFiles, sourceZip } from '../src/local';

let temp = '';
afterEach(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

async function fixture() {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-root-')));
  const workspace = join(temp, 'research'), selected = join(workspace, 'manuscript');
  await mkdir(selected, { recursive: true });
  return { workspace, selected };
}

function source(files: Record<string, string>, beforeRead?: () => Promise<void>) {
  const snapshot = { head: 'a', branch: 'main', files: new Map(Object.keys(files).map(path => [path, { oid: 'b', mode: '100644' }])) } as Snapshot;
  const remote = { read: async (_s: Snapshot, path: string) => { await beforeRead?.(); return Buffer.from(files[path]!); } } as unknown as Remote;
  return { snapshot, remote };
}

test('first project download checks only the selected empty folder', async () => {
  const { workspace, selected } = await fixture();
  await mkdir(join(workspace, 'data'));
  await writeFile(join(workspace, 'notes.txt'), 'keep');
  const { remote, snapshot } = source({ 'main.tex': 'paper', 'chapters/intro.tex': 'chapter' });
  await exportSources(remote, snapshot, selected);
  expect(await readFile(join(selected, 'main.tex'), 'utf8')).toBe('paper');
  expect(await readFile(join(selected, 'chapters/intro.tex'), 'utf8')).toBe('chapter');
  expect(await readFile(join(workspace, 'notes.txt'), 'utf8')).toBe('keep');
  expect(await readdir(join(workspace, 'data'))).toEqual([]);
});

test('missing or replaced synchronization roots cannot be scanned, packaged or downloaded', async () => {
  const { selected } = await fixture(), target = join(temp, 'elsewhere');
  await mkdir(target);
  await writeFile(join(target, 'outside.tex'), 'outside');
  await rename(selected, selected + '-old');
  const { remote, snapshot } = source({ 'sub/main.tex': 'paper' });
  for (const operation of [() => localFiles(selected), () => sourceZip(selected, []), () => exportSources(remote, snapshot, selected)])
    await expect(operation()).rejects.toThrow(/同步文件夹.*重新选择/);
  await symlink(target, selected, 'dir');
  for (const operation of [() => localFiles(selected), () => sourceZip(selected, []), () => exportSources(remote, snapshot, selected)])
    await expect(operation()).rejects.toThrow(/同步文件夹.*重新选择/);
  expect(await readdir(target)).toEqual(['outside.tex']);
});

test('download stops if the selected folder changes while a remote file is being read', async () => {
  const { selected } = await fixture(), target = join(temp, 'elsewhere');
  await mkdir(target);
  const { remote, snapshot } = source({ 'sub/main.tex': 'paper' }, async () => {
    await rename(selected, selected + '-old');
    await symlink(target, selected, 'dir');
  });
  await expect(exportSources(remote, snapshot, selected)).rejects.toThrow(/同步文件夹.*重新选择/);
  expect(await readdir(target)).toEqual([]);
});

test('a macOS system alias in a workspace ancestor is accepted', async () => {
  const { workspace, selected } = await fixture();
  await writeFile(join(selected, 'main.tex'), 'paper');
  const alias = (path: string) => process.platform === 'darwin'
    ? path.replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, '/$1') : path;
  const selectedViaAlias = alias(selected);
  expect(await localFiles(selectedViaAlias)).toEqual(['main.tex']);
  expect((await sourceZip(selectedViaAlias, ['main.tex'])).length).toBeGreaterThan(0);
  const empty = join(workspace, 'empty');
  await mkdir(empty);
  const { remote, snapshot } = source({ 'remote.tex': 'downloaded' });
  await exportSources(remote, snapshot, alias(empty));
  expect(await readFile(join(empty, 'remote.tex'), 'utf8')).toBe('downloaded');
});

test('a replaced parent cannot redirect a synchronization root to another project', async () => {
  const { workspace, selected } = await fixture(), outside = join(temp, 'outside');
  await mkdir(join(outside, 'manuscript'), { recursive: true });
  await writeFile(join(outside, 'manuscript', 'outside.tex'), 'outside');
  await rename(workspace, workspace + '-old');
  await symlink(outside, workspace, 'dir');
  const { remote, snapshot } = source({ 'sub/main.tex': 'paper' });
  for (const operation of [() => localFiles(selected), () => sourceZip(selected, []), () => exportSources(remote, snapshot, selected)])
    await expect(operation()).rejects.toThrow(/同步文件夹.*重新选择/);
  expect(await readdir(join(outside, 'manuscript'))).toEqual(['outside.tex']);
});

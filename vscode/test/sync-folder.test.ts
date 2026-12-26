import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSyncFolder, selectSyncFolder } from '../src/sync-folder';

let temp = '';
afterEach(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

async function fixture() {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-folder-')));
  const workspace = join(temp, 'workspace');
  await mkdir(join(workspace, 'manuscript', 'chapters'), { recursive: true });
  return workspace;
}

test('selects the workspace root or a nested folder and restores the same folder', async () => {
  const workspace = await fixture(), nested = join(workspace, 'manuscript', 'chapters');
  expect(await resolveSyncFolder(workspace, undefined)).toEqual({ root: workspace, relative: '' });
  expect(await resolveSyncFolder(workspace, '')).toEqual({ root: workspace, relative: '' });
  expect(await selectSyncFolder(workspace, workspace)).toEqual({ root: workspace, relative: '' });
  expect(await selectSyncFolder(workspace, nested)).toEqual({ root: nested, relative: 'manuscript/chapters' });
  expect(await resolveSyncFolder(workspace, 'manuscript/chapters')).toEqual({ root: nested, relative: 'manuscript/chapters' });
});

test('rejects invalid stored paths and neighboring directories with the same prefix', async () => {
  const workspace = await fixture(), neighbor = workspace + '-other';
  await mkdir(neighbor);
  for (const saved of [null, 123, {}, '../workspace-other', '/etc', 'manuscript//chapters', 'manuscript/../chapters', 'manuscript\\chapters', '.git', 'manuscript/.git/config', 'manuscript\0foo']) {
    await expect(resolveSyncFolder(workspace, saved)).rejects.toThrow(/重新选择/);
  }
  await expect(selectSyncFolder(workspace, neighbor)).rejects.toThrow(/重新选择/);
  await expect(selectSyncFolder(workspace, join(workspace, '..', 'workspace-other'))).rejects.toThrow(/重新选择/);
});

test('a removed, moved, or linked folder cannot silently become another synchronization root', async () => {
  const workspace = await fixture(), folder = join(workspace, 'manuscript'), moved = join(workspace, 'moved');
  await rename(folder, moved);
  await expect(resolveSyncFolder(workspace, 'manuscript')).rejects.toThrow(/重新选择/);
  await symlink(moved, folder, 'dir');
  await expect(resolveSyncFolder(workspace, 'manuscript')).rejects.toThrow(/重新选择/);
  await expect(selectSyncFolder(workspace, folder)).rejects.toThrow(/重新选择/);
  await expect(selectSyncFolder(workspace, join(folder, 'chapters'))).rejects.toThrow(/重新选择/);
  await writeFile(join(workspace, 'file.tex'), 'test');
  await expect(selectSyncFolder(workspace, join(workspace, 'file.tex'))).rejects.toThrow(/重新选择/);
});

test('accepts a workspace ancestor alias without allowing symlinks inside the workspace', async () => {
  const workspace = await fixture();
  const alias = join(temp, 'alias');
  // A platform alias can appear above the workspace directory itself.
  await symlink(temp, alias, 'dir');
  const viaAlias = join(alias, 'workspace', 'manuscript');
  expect(await selectSyncFolder(workspace, viaAlias)).toEqual({ root: join(workspace, 'manuscript'), relative: 'manuscript' });
  const externalLink = join(temp, 'external-link');
  await symlink(workspace, externalLink, 'dir');
  await expect(selectSyncFolder(workspace, join(externalLink, 'manuscript'))).rejects.toThrow(/重新选择/);
});

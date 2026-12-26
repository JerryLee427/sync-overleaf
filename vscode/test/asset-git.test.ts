import { afterEach, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Remote } from '../src/git';
import { gitAssetRemote } from '../src/assets/git-remote';

let tmp = '';
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.email=test@localhost', '-c', 'user.name=Test',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
], { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();

afterEach(async () => { if (tmp) await rm(tmp, { recursive: true, force: true }); });
test('Git asset transfer preserves unrelated files and verifies snapshots', async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), 'asset-git-')));
  const bare = join(tmp, 'remote.git'), other = join(tmp, 'other');
  git(tmp, 'init', '--bare', '-q', '-b', 'main', bare);
  git(tmp, 'clone', '-q', bare, other);
  await mkdir(join(other, 'figures'));
  await writeFile(join(other, 'main.tex'), 'untouched');
  await writeFile(join(other, 'figures', 'old.pdf'), Buffer.from([0, 1, 255]));
  git(other, 'add', '.'); git(other, 'commit', '-qm', 'initial'); git(other, 'push', '-q', 'origin', 'main');
  const remote = gitAssetRemote(new Remote(join(tmp, 'repo.git'), bare));
  const initial = await remote.list();
  expect(initial.folders).toContain('figures');
  const version = initial.files.find((file) => file.path === 'figures/old.pdf')!.version;
  expect(await remote.read('figures/old.pdf', version)).toEqual(Buffer.from([0, 1, 255]));
  const image = Buffer.from([0, 1, 2, 255, 0]);
  await remote.write('figures/nested/new.png', image, null);
  expect(await remote.read('figures/nested/new.png', (await remote.list()).files.find((f) => f.path.endsWith('new.png'))!.version)).toEqual(image);
  await expect(remote.write('figures/nested/new.png', Buffer.from([8]), null)).rejects.toThrow('已变化');
  await remote.write('figures/old.pdf', Buffer.from([5]), version);
  await expect(remote.read('figures/old.pdf', version)).rejects.toThrow('已变化');
  git(other, 'pull', '--ff-only', '-q');
  expect(await readFile(join(other, 'main.tex'), 'utf8')).toBe('untouched');
  expect(await readFile(join(other, 'figures', 'old.pdf'))).toEqual(Buffer.from([5]));
  expect(await readFile(join(other, 'figures', 'nested', 'new.png'))).toEqual(image);
  await expect(remote.write('../outside', Buffer.from('bad'), null)).rejects.toThrow();
});

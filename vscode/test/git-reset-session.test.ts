import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, test, vi } from 'vitest';
import { Engine } from '../src/engine';
import type { Remote } from '../src/git';
import { binding, bindingGeneration, pair, setPairs, Store, withLock, browserDir } from '../src/store';
import { consumeGitResetId, gitResetId, inspectBindings, resetBinding } from '../src/bindings';

let temp = '';
afterEach(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
  temp = '';
});

test('old Git window cannot inspect or synchronize a replacement binding in the same directory', async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-git-session-')));
  const root = join(temp, 'paper'), home = join(temp, 'storage');
  await mkdir(root);
  await writeFile(join(root, 'main.tex'), 'local original\n');
  const store = new Store(home, '0123456789abcdef01234567');
  await mkdir(store.dir, { recursive: true });
  const old = binding(store.id, root);
  setPairs(old, [pair('main.tex', 'main.tex')]);
  old.pairs[0]!.base = 'old shared text';
  await store.save(old);

  const fetch = vi.fn(async () => { throw Error('unexpected fetch'); });
  const remote = { fetch } as unknown as Remote;
  const oldWindow = new Engine(store, remote, () => false, root, bindingGeneration(old));
  const replacement = binding(store.id, root);
  setPairs(replacement, [pair('main.tex', 'main.tex')]);
  replacement.mode = 'preview';
  await store.save(replacement);

  expect(bindingGeneration(replacement)).not.toBe(bindingGeneration(old));
  expect(replacement.pairs[0]!.base).toBeUndefined();
  expect(replacement.pairs[0]!.id).not.toBe(old.pairs[0]!.id);
  await expect(oldWindow.run({ inspect: true })).rejects.toThrow('绑定已重新开始');
  await expect(oldWindow.synchronize()).rejects.toThrow('绑定已重新开始');
  expect(fetch).not.toHaveBeenCalled();
  expect(await readFile(join(root, 'main.tex'), 'utf8')).toBe('local original\n');
  expect(await store.config()).toEqual(replacement);
});

test('legacy binding has stable session identity but differs from every fresh binding', () => {
  const fresh = binding('0123456789abcdef01234567', '/tmp/paper');
  const legacy = { ...fresh };
  delete legacy.generation;
  expect(bindingGeneration(legacy)).toBe('legacy');
  expect(bindingGeneration(fresh)).not.toBe('legacy');
});

test('reset archives a pending Git job, then a fresh preview only compares the two current versions', async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-git-reset-')));
  const root = join(temp, 'paper'), home = join(temp, 'storage');
  await mkdir(root);
  await writeFile(join(root, 'main.tex'), '本地当前稿\n');
  const store = new Store(home, '0123456789abcdef01234567');
  await mkdir(store.dir, { recursive: true });
  const old = binding(store.id, root);
  setPairs(old, [pair('main.tex', 'main.tex')]);
  old.pairs[0]!.base = '旧共同稿\n';
  old.pending = {
    id: '01234567-89ab-4cde-8f01-23456789abcd', time: 1234,
    head: 'before', root, commit: 'old-commit', mode: 'auto', manual: false,
    steps: [{
      id: old.pairs[0]!.id, local: 'main.tex', cloud: 'main.tex',
      beforeLocal: '旧本地\n', beforeRemote: '旧网页\n', target: '旧目标\n',
    }],
  };
  await store.archive(old.pending);
  await store.save(old);
  const selected = (await inspectBindings(home)).bindings.find((b) => b.kind === 'git');
  expect(selected?.pending).toBe(true);
  await resetBinding(home, selected!);
  expect(await store.config()).toBeUndefined();
  expect(await store.history()).toHaveLength(1);
  expect(await store.backup((await store.history())[0]!)).toEqual(old.pending);
  const resetId = await gitResetId(home, root);
  expect(resetId).toMatch(/^[a-f0-9-]{36}$/);

  const fresh = binding(store.id, root);
  fresh.mode = 'preview';
  setPairs(fresh, [pair('main.tex', 'main.tex')]);
  await withLock(browserDir(home, root), async () => {
    await store.save(fresh);
    await consumeGitResetId(home, root, resetId);
  });
  expect(await gitResetId(home, root)).toBe('');
  const fetch = vi.fn(async () => ({
    head: 'new-head', branch: 'main',
    files: new Map([['main.tex', { oid: 'new', mode: '100644' }]]),
  }));
  const push = vi.fn(), prepare = vi.fn();
  const remote = { fetch, read: async () => Buffer.from('网页当前稿\n'), push, prepare } as unknown as Remote;
  const report = await new Engine(store, remote, () => false, root, bindingGeneration(fresh)).run();
  expect(report.rows[0]?.status).toBe('首次待对齐');
  expect(report.rows[0]?.review).toMatchObject({ local: '本地当前稿\n', remote: '网页当前稿\n' });
  expect(push).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(await readFile(join(root, 'main.tex'), 'utf8')).toBe('本地当前稿\n');
  expect((await store.config())?.pending).toBeUndefined();
});

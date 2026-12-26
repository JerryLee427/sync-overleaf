import { afterEach, beforeEach, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../src/engine';
import { binding, pair, setPairs, Store } from '../src/store';
import { GitFailure, projectId, Remote } from '../src/git';
import { exportSources, localFiles, sourceZip } from '../src/local';
import { unzipSync } from 'fflate';

const id = '0123456789abcdef01234567';
const base = 'title\n\nbody\n\nend\n';
let root: string,
  local: string,
  cloud: string,
  store: Store,
  remote: Remote,
  engine: Engine,
  dirty = false;
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.email=test@localhost',
      '-c',
      'user.name=Test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
const localFile = () => join(local, 'paper.tex');
const get = () => readFile(localFile(), 'utf8');
const cloudFile = () => readFile(join(cloud, 'main.tex'), 'utf8');
async function cloudSave(text: string) {
  await writeFile(join(cloud, 'main.tex'), text);
  git(cloud, 'add', '--', 'main.tex');
  git(cloud, 'commit', '-qm', 'collaborator');
  git(cloud, 'push', '-q', 'origin', 'main');
}
async function change(fn: (b: ReturnType<typeof binding>) => void) {
  const b = (await store.config())!;
  fn(b);
  await store.save(b);
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ol-tests-')));
  local = join(root, 'local');
  cloud = join(root, 'collaborator');
  dirty = false;
  const url = join(root, 'remote');
  git(root, 'init', '--bare', '-q', '-b', 'main', url);
  git(root, 'clone', '-q', url, cloud);
  await mkdir(local);
  await writeFile(localFile(), base);
  await writeFile(join(cloud, 'figure.png'), Buffer.from([0, 42]));
  await writeFile(join(cloud, 'other.tex'), 'original');
  git(cloud, 'add', '--', 'figure.png', 'other.tex');
  await cloudSave(base);
  store = new Store(join(root, 'private'), id);
  remote = new Remote(join(store.dir, 'git'), url);
  const b = binding(id, local);
  setPairs(b, [pair('paper.tex', 'main.tex')]);
  await store.withLock(() => store.save(b));
  engine = new Engine(store, remote, () => dirty);
  await engine.run();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
test('mapped non-Git directory, independent changes, exact tree, no repeat', async () => {
  await writeFile(localFile(), base.replace('title', 'new title').replaceAll('\n', '\r\n'));
  await cloudSave(base.replace('end', 'new end'));
  const result = await engine.run();
  expect(result.count).toBe(1);
  expect(await get()).toBe('new title\r\n\r\nbody\r\n\r\nnew end\r\n');
  git(cloud, 'pull', '--ff-only', '-q');
  expect(await cloudFile()).toBe((await get()).replaceAll('\r\n', '\n'));
  expect(git(cloud, 'diff', '--name-only', 'HEAD^', 'HEAD')).toBe('main.tex');
  expect((await engine.run()).pushed).toBeUndefined();
  expect((await store.history()).length).toBe(1);
});
test('local only, cloud only and changes matching on both sides', async () => {
  await cloudSave('remote');
  expect((await engine.run()).pushed).toBeUndefined();
  expect(await get()).toBe('remote');
  await cloudSave('both');
  await writeFile(localFile(), 'both');
  expect((await engine.run()).count).toBe(0);
  await writeFile(localFile(), 'local');
  expect((await engine.run()).pushed).toBeTruthy();
});
test('first connection checks unequal paired versions without changing either side', async () => {
  await change((b) => { delete b.pairs[0]!.base; });
  await writeFile(localFile(), '本地新稿\n');
  await cloudSave('网页新稿\n');
  const before = (await store.history()).length;
  const report = await engine.run();
  expect(report.rows[0]?.status).toBe('首次待对齐');
  expect(report.count).toBe(0);
  expect(await get()).toBe('本地新稿\n');
  expect(await cloudFile()).toBe('网页新稿\n');
  expect((await store.history()).length).toBe(before);
  await engine.run({ choice: { id: report.rows[0]!.pair.id, fingerprint: report.rows[0]!.review!.fingerprint, text: '组合后\n' } });
  expect(await get()).toBe('组合后\n');
  git(cloud, 'pull', '--ff-only', '-q');
  expect(await cloudFile()).toBe('组合后\n');
  const saved = await store.backup((await store.history())[0]!);
  expect(saved.root).toBe(local);
  expect(saved.steps[0]).toMatchObject({ beforeLocal: '本地新稿\n', beforeRemote: '网页新稿\n', target: '组合后\n' });
});
test('disabled file types keep their pairs and never write until enabled', async () => {
  await writeFile(join(local, 'reference.bib'), '@article{local}\n');
  await writeFile(join(cloud, 'reference.bib'), '@article{remote}\n');
  git(cloud, 'add', '--', 'reference.bib');
  git(cloud, 'commit', '-qm', 'add references');
  git(cloud, 'push', '-q', 'origin', 'main');
  await change((b) => {
    b.pairs.push(pair('reference.bib', 'reference.bib'));
    b.types = ['tex'];
  });
  const paused = await engine.run();
  expect(paused.rows[1]?.status).toMatch(/已暂停/);
  expect(await readFile(join(local, 'reference.bib'), 'utf8')).toBe('@article{local}\n');
  await change((b) => { b.types = ['tex', 'bib']; });
  const active = await engine.run();
  expect(active.rows[1]?.status).toBe('首次待对齐');
  expect(await readFile(join(local, 'reference.bib'), 'utf8')).toBe('@article{local}\n');
  expect((await store.config())!.pairs).toHaveLength(2);
});
test('reference, notes and class files synchronize in both directions', async () => {
  const paths = ['reference.bib', 'notes.md', 'notes.txt', 'template.cls'];
  for (const path of paths) {
    await writeFile(join(local, path), '初始\n');
    await writeFile(join(cloud, path), '初始\n');
  }
  git(cloud, 'add', '--', ...paths);
  git(cloud, 'commit', '-qm', 'initial text files');
  git(cloud, 'push', '-q', 'origin', 'main');
  await change((b) => { b.pairs.push(...paths.map((path) => pair(path, path))); b.types = ['tex', 'bib', 'md', 'txt', 'cls']; });
  await engine.run();
  for (const path of paths) await writeFile(join(local, path), `本地 ${path}  \n`);
  expect((await engine.run()).count).toBe(paths.length);
  git(cloud, 'pull', '--ff-only', '-q');
  for (const path of paths) {
    expect(await readFile(join(cloud, path), 'utf8')).toBe(`本地 ${path}  \n`);
    await writeFile(join(cloud, path), `网页 ${path}  \n`);
  }
  git(cloud, 'add', '--', ...paths);
  git(cloud, 'commit', '-qm', 'remote text edits');
  git(cloud, 'push', '-q', 'origin', 'main');
  expect((await engine.run()).count).toBe(paths.length);
  for (const path of paths) expect(await readFile(join(local, path), 'utf8')).toBe(`网页 ${path}  \n`);
});
test('dirty files, mode overrides, pause and restart', async () => {
  await cloudSave('remote');
  dirty = true;
  expect((await engine.run()).rows[0]?.status).toBe('等待保存');
  dirty = false;
  await change((b) => {
    b.mode = 'preview';
  });
  await engine.run();
  expect(await get()).toBe(base);
  await change((b) => {
    b.mode = 'receive';
  });
  await engine.run();
  expect(await get()).toBe('remote');
  await writeFile(localFile(), 'draft');
  expect((await engine.run()).pushed).toBeUndefined();
  await change((b) => {
    b.paused = true;
  });
  await expect(engine.run()).rejects.toThrow('暂停');
});
test('conflict review checks input identity and applies one decision', async () => {
  await cloudSave('remote');
  await writeFile(localFile(), 'local');
  const row = (await engine.run()).rows[0]!;
  expect(row.status).toContain('冲突');
  const choice = { ...row.review!, text: 'choice' };
  await cloudSave('later');
  await expect(engine.run({ choice })).rejects.toThrow('已变化');
  const latest = (await engine.run()).rows[0]!.review!;
  await engine.run({ choice: { ...latest, text: 'final' } });
  expect(await get()).toBe('final');
  git(cloud, 'pull', '--ff-only', '-q');
  expect(await cloudFile()).toBe('final');
});
test('missing and shelved paths never delete or obstruct another pair', async () => {
  await change((b) => {
    b.pairs.push({ ...pair('a.tex', 'other.tex'), base: 'original' });
  });
  await unlink(localFile());
  await writeFile(join(local, 'a.tex'), 'changed');
  expect((await engine.run()).count).toBe(1);
  await change((b) => {
    b.pairs[0]!.shelved = true;
  });
  expect((await engine.run()).rows[0]?.status).toBe('已搁置');
  expect((await remote.fetch()).files.has('main.tex')).toBe(true);
});
test('rejected concurrent push leads to conflict, never force overwrites', async () => {
  const push = remote.push.bind(remote);
  let once = true;
  remote.push = async (s, c) => {
    if (once) {
      once = false;
      await cloudSave('new remote');
    }
    await push(s, c);
  };
  await writeFile(localFile(), 'my draft');
  await expect(engine.run()).rejects.toThrow();
  expect((await store.config())?.pending).toBeTruthy();
  expect((await engine.run()).rows[0]?.status).toContain('冲突');
  expect(await get()).toBe('my draft');
  expect(await cloudFile()).toBe('new remote');
});
test.each([true, false])('lost reply with applied=%s survives restart, no duplicate', async (applied) => {
  const push = remote.push.bind(remote);
  remote.push = async (s, c) => {
    if (applied) await push(s, c);
    throw new Error('timeout');
  };
  await writeFile(localFile(), 'local\n');
  await expect(engine.run()).rejects.toThrow('timeout');
  remote.push = push;
  const retry = await new Engine(store, remote).run();
  expect(!!retry.pushed).toBe(!applied);
  git(cloud, 'pull', '--ff-only', '-q');
  expect(git(cloud, 'rev-list', '--count', 'HEAD')).toBe('2');
  expect((await store.config())?.pending).toBeUndefined();
});
test('local editor changes during push are kept after restart', async () => {
  const push = remote.push.bind(remote);
  remote.push = async (s, c) => {
    await push(s, c);
    await writeFile(localFile(), 'later');
    throw new Error('quit');
  };
  await writeFile(localFile(), 'draft');
  await expect(engine.run()).rejects.toThrow('quit');
  expect((await engine.run()).rows[0]!.status).toContain('请审阅');
  expect(await get()).toBe('later');
});
test('user Git history, staged files and remotes are left intact', async () => {
  git(local, 'init', '-q', '-b', 'work');
  git(local, 'add', '--', 'paper.tex');
  git(local, 'commit', '-qm', 'local');
  git(local, 'remote', 'add', 'elsewhere', join(root, 'unrelated'));
  await writeFile(localFile(), 'staged');
  git(local, 'add', '--', 'paper.tex');
  const before = git(local, 'rev-parse', 'HEAD');
  await cloudSave('remote');
  await engine.run();
  expect(git(local, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(local, 'show', ':paper.tex')).toBe('staged');
  expect(git(local, 'remote')).toBe('elsewhere');
});
test('exclusive writers, mapping identity, unaligned and path checks', async () => {
  await store.withLock(() => expect(store.withLock(async () => {})).rejects.toThrow('窗口'));
  await change((b) => setPairs(b, [pair('paper.tex', 'other.tex')]));
  expect((await engine.run()).rows[0]!.status).toContain('首次');
  const b = (await store.config())!;
  expect(() => setPairs(b, [pair('a.tex', 'main.tex'), pair('b.tex', 'main.tex')])).toThrow();
  expect(() => pair('../file.tex', 'main.tex')).toThrow();
  expect(() => projectId('https://git@other.example/' + id)).toThrow();
});
test('archive excludes dotfiles and links, exports complete cloud tree', async () => {
  await writeFile(join(local, '.env'), 'secret');
  await symlink(localFile(), join(local, 'link.tex'));
  const files = await localFiles(local, true);
  expect(Object.keys(unzipSync(await sourceZip(local, files)))).toEqual(['paper.tex']);
  const out = join(root, 'new');
  await mkdir(out);
  await exportSources(remote, await remote.fetch(), out);
  expect(await readFile(join(out, 'figure.png'))).toEqual(Buffer.from([0, 42]));
});
test('independent settings and shelved state survive a fresh store', async () => {
  const other = '1123456789abcdef01234567';
  const storeB = new Store(join(root, 'private'), other);
  const b = binding(other, join(root, 'other'));
  b.mode = 'preview';
  b.minutes = 10;
  await storeB.withLock(() => storeB.save(b));
  await change((a) => {
    a.pairs[0]!.shelved = true;
  });
  const a2 = await new Store(join(root, 'private'), id).config();
  expect(a2).toMatchObject({ mode: 'auto', minutes: 5, pairs: [{ shelved: true }] });
  expect(await new Store(join(root, 'private'), other).config()).toMatchObject({
    mode: 'preview',
    minutes: 10,
  });
  await expect(new Engine(store, remote, undefined, b.root).run()).rejects.toThrow('本地绑定');
});
test('another client changes an unpaired asset before push, replan once', async () => {
  const push = remote.push.bind(remote);
  let count = 0;
  remote.push = async (s, c) => {
    if (++count === 1) {
      await writeFile(join(cloud, 'figure.png'), Buffer.from([0, 89]));
      git(cloud, 'add', '--', 'figure.png');
      git(cloud, 'commit', '-qm', 'changed asset');
      git(cloud, 'push', '-q', 'origin', 'main');
    }
    await push(s, c);
  };
  await writeFile(localFile(), 'updated text');
  expect((await engine.synchronize()).count).toBe(1);
  expect(count).toBe(2);
  const snap = await remote.fetch();
  expect(await remote.read(snap, 'figure.png')).toEqual(Buffer.from([0, 89]));
  expect((await remote.read(snap, 'main.tex')).toString()).toBe('updated text');
});
test('storage failure before publication cancels the batch, no new revision', async () => {
  const head = (await remote.fetch()).head;
  await writeFile(localFile(), 'important');
  store.archive = async () => {
    throw new Error('ENOSPC');
  };
  await expect(engine.run()).rejects.toThrow('ENOSPC');
  expect((await remote.fetch()).head).toBe(head);
  expect(await get()).toBe('important');
  expect((await store.config())!.pending).toBeUndefined();
});
test('rate limit backs off; invalid token stops automatic attempts; manual repair', async () => {
  const fetch = remote.fetch.bind(remote);
  remote.fetch = async () => {
    throw new GitFailure('limited', '429');
  };
  const t = Date.now();
  await expect(engine.run()).rejects.toThrow('429');
  expect((await store.config())!.nextAttempt).toBeGreaterThanOrEqual(t + 600000);
  remote.fetch = async () => {
    throw new GitFailure('auth', '401');
  };
  await expect(engine.run()).rejects.toThrow('401');
  expect((await store.config())!.needsAuth).toBe(true);
  remote.fetch = fetch;
  await engine.run();
  expect((await store.config())!.needsAuth).toBeUndefined();
});
test('backup contains both pre-write versions; explicit restore takes same checked path', async () => {
  await cloudSave('remote');
  await engine.run();
  const backup = await store.backup((await store.history())[0]!);
  expect(backup.steps[0]).toMatchObject({ beforeLocal: base, beforeRemote: 'remote' });
  const review = (await engine.run({ inspect: true })).rows[0]!.review!;
  await engine.run({ choice: { ...review, text: backup.steps[0]!.beforeLocal } });
  expect(await get()).toBe(base);
  expect(await store.history()).toHaveLength(2);
  const snap = await remote.fetch();
  expect((await remote.read(snap, 'main.tex')).toString()).toBe(base);
});
test('pause after backup stops publication, leaves local and remote intact', async () => {
  await writeFile(localFile(), 'new');
  await expect(engine.run({ active: () => false })).rejects.toThrow('暂停');
  expect(await get()).toBe('new');
  const snap = await remote.fetch();
  expect((await remote.read(snap, 'main.tex')).toString()).toBe(base);
  expect((await store.config())!.pending).toBeUndefined();
});
test('a pending auto download is not applied after switching to preview', async () => {
  await cloudSave('remote');
  const fetch = remote.fetch.bind(remote);
  let calls = 0;
  remote.fetch = async () => {
    if (++calls === 2) throw new Error('offline');
    return fetch();
  };
  await expect(engine.run()).rejects.toThrow('offline');
  await change((b) => {
    b.mode = 'preview';
  });
  const report = await engine.run();
  expect(report.rows[0]?.status).toContain('请审阅');
  expect(await get()).toBe(base);
});
test('when one file conflicts, the independent chapter still syncs', async () => {
  await change((b) => {
    b.pairs.push({ ...pair('a.tex', 'other.tex'), base: 'original' });
  });
  await writeFile(join(local, 'a.tex'), 'chapter');
  await cloudSave('their title');
  await writeFile(localFile(), 'our title');
  const r = await engine.run();
  expect(r.count).toBe(1);
  expect(r.rows[0]?.status).toContain('冲突');
  const snap = await remote.fetch();
  expect((await remote.read(snap, 'other.tex')).toString()).toBe('chapter');
  expect((await remote.read(snap, 'main.tex')).toString()).toBe('their title');
  expect(await get()).toBe('our title');
});
test('legacy master branch discovered and kept, including a path with spaces', async () => {
  const bare = join(root, 'legacy.git');
  git(root, 'init', '--bare', '-q', '-b', 'master', bare);
  await writeFile(join(cloud, '章节 甲.tex'), 'chapter v1');
  git(cloud, 'add', '--', '章节 甲.tex');
  git(cloud, 'commit', '-qm', 'legacy input');
  git(cloud, 'push', '-q', bare, 'HEAD:refs/heads/master');
  const old = new Remote(join(root, 'old'), bare);
  const s = await old.fetch();
  expect(s.branch).toBe('master');
  const commit = await old.prepare(s, new Map([['章节 甲.tex', Buffer.from('chapter v2')]]));
  await old.push(s, commit);
  const after = await old.fetch();
  expect((await old.read(after, '章节 甲.tex')).toString()).toBe('chapter v2');
  expect(after.files.get('main.tex')).toEqual(s.files.get('main.tex'));
});
test('empty text syncs as text, while links and invalid encodings stay isolated', async () => {
  await writeFile(localFile(), '');
  expect((await engine.run()).count).toBe(1);
  const empty = await remote.fetch();
  expect(await remote.read(empty, 'main.tex')).toHaveLength(0);
  for (const bytes of [Buffer.from('a\r\nb\n'), Buffer.from([255, 255]), Buffer.from([0, 1])]) {
    await writeFile(localFile(), bytes);
    expect((await engine.run()).rows[0]?.status).toContain('无法读取');
  }
  await unlink(localFile());
  await symlink(join(cloud, 'main.tex'), localFile());
  expect((await engine.run()).rows[0]?.status).toContain('无法读取');
  expect((await remote.fetch()).head).toBe(empty.head);
  expect(await cloudFile()).toBe(base);
});
test('missing cloud file never removes the local original, shelving persists through restart', async () => {
  await unlink(join(cloud, 'main.tex'));
  git(cloud, 'add', '--', 'main.tex');
  git(cloud, 'commit', '-qm', 'removed');
  git(cloud, 'push', '-q', 'origin', 'main');
  expect((await engine.run()).rows[0]?.status).toContain('云端缺失');
  await change((b) => {
    b.pairs[0]!.shelved = true;
  });
  const restarted = new Engine(new Store(join(root, 'private'), id), remote);
  expect((await restarted.run()).rows[0]?.status).toBe('已搁置');
  expect(await get()).toBe(base);
  expect((await remote.fetch()).files.has('main.tex')).toBe(false);
});
test('stale choice after a local AI save cannot overwrite the new text', async () => {
  await writeFile(localFile(), 'first version');
  await cloudSave('collaborator');
  const review = (await engine.run({ inspect: true })).rows[0]!.review!;
  await writeFile(localFile(), 'later AI save');
  await expect(engine.run({ choice: { ...review, text: 'stale' } })).rejects.toThrow('已变化');
  expect(await get()).toBe('later AI save');
  expect(await cloudFile()).toBe('collaborator');
});
test('binding checksum and exclusive writes protect the workspace', async () => {
  const path = join(store.dir, 'binding.json');
  const record = JSON.parse(await readFile(path, 'utf8'));
  record.data = record.data.replace('"mode":"auto"', '"mode":"preview"');
  await writeFile(path, JSON.stringify(record));
  await expect(engine.run()).rejects.toThrow('校验失败');
  expect(await get()).toBe(base);
  expect(await cloudFile()).toBe(base);
});

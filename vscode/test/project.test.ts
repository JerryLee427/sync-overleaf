import { test, expect } from 'vitest';
import { mkdtemp, realpath, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clean, ConfigStore, localList, recommend } from '../src/browser/mappings';
import { localFiles } from '../src/local';
import { BrowserSync } from '../src/browser/sync';

const file = (path: string, i = 1) => ({ path, documentId: String(i).repeat(24) });
const id = '1'.repeat(24);
test('reject both sides of ambiguous directories, aliases, unsafe names and duplicate identities', () => {
  const paths = [
    'Main.tex',
    'main.tex',
    'D/a.tex',
    'd/b.tex',
    'D/c.tex',
    'é.tex',
    'e\u0301.tex',
    'a.tex',
    'a.tex/file.tex',
    '../x.tex',
    '/x.tex',
    '.git/x.tex',
    'f.TEX',
    'a\u202eb.tex',
    'b.tex',
    'b.tex',
  ];
  expect(localList(paths)).toEqual(['f.TEX']);
  expect(clean([file('a.tex'), file('b.tex')])).toEqual([]);
});
test('recommend exact paths, optional unique names, never override saved ID, manual bindings or exclusions', () => {
  const names = ['main.tex', 'p/main.tex', 'x.tex', 'k/z.tex', 'ab.tex'];
  const files = [
    file('main.tex'),
    file('sub/main.tex', 2),
    file('nested/x.tex', 3),
    file('k/z.tex', 4),
    file('ab.tex', 5),
  ];
  expect(recommend(names, files, [], [], false).map((p) => p.local)).toEqual([
    'main.tex',
    'k/z.tex',
    'ab.tex',
  ]);
  const pairs = [
    { local: 'main.tex', ...file('main.tex', 9) },
    { local: 'ab.tex', ...file('sub/main.tex', 2) },
  ];
  expect(recommend(names, files, pairs, ['k/z.tex'], true)).toEqual([{ local: 'x.tex', ...files[2] }]);
  expect(recommend(['p/x.tex', 'q/x.tex'], files, [], [], true)).toEqual([]);
  expect(
    recommend(['a.tex'], [file('a.tex', 2)], [{ local: 'old.tex', ...file('a.tex') }], [], true),
  ).toEqual([]);
});
test('workspace and project scoped settings reject a stale update', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tex-config-'));
  try {
    const store = new ConfigStore(root, root, id);
    const saved = await store.save(
      undefined,
      [{ local: 'one.tex', ...file('two.tex') }],
      ['omit.tex'],
      'receive',
    );
    expect(await new ConfigStore(root, root, id).load()).toEqual(saved);
    expect(await new ConfigStore(root, root + '2', id).load()).toBeUndefined();
    expect(await new ConfigStore(root, root, '2'.repeat(24)).load()).toBeUndefined();
    await store.save(saved, [], [], 'auto');
    await expect(store.save(saved, [], [], 'preview')).rejects.toThrow(/其他窗口/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('project scan never sends, rejects links and dirty editors, classifies both directions using verified equality', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tex-scan-')));
  try {
    await mkdir(join(root, 'chapters'));
    const local = 'chapters/main.tex';
    const target = join(root, local);
    await writeFile(target, 'first\n');
    await symlink(target, join(root, 'link.tex'));
    await writeFile(join(root, '.hidden.tex'), 'secret');
    expect(await localFiles(root, false, true)).toEqual([local]);
    const editor = { dirty: false, text: 'first\n', version: 1 };
    const sync = new BrowserSync(
      join(root, 'data'),
      root,
      local,
      {
        connected: true,
        request: async () => {
          throw Error();
        },
      },
      () => editor,
    );
    const scan = async (text: string, issue = '') =>
      (await sync.scan({ projectId: id, ...file('r.tex'), text }, issue)).plan;
    expect((await scan('remote')).status).toMatch(/首次/);
    await scan(editor.text, 'unverified');
    expect((await scan('remote')).status).toMatch(/首次/);
    await scan(editor.text);
    expect((await scan('remote')).direction).toBe('pull');
    editor.dirty = true;
    expect((await scan('remote')).blocked).toMatch(/未保存/);
    editor.dirty = false;
    editor.text = 'new';
    await writeFile(target, editor.text);
    expect((await scan('first\n')).direction).toBe('push');
    expect((await scan('remote')).status).toMatch(/冲突/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

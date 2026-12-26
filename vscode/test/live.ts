// Explicit opt-in. Not included in npm test or in the VSIX.
import { Engine } from '../src/engine';
import { Remote, projectId } from '../src/git';
import { binding, pair, setPairs, Store } from '../src/store';
import { mkdtemp, realpath, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { decode, encode } from '../src/local';

async function run() {
  const id = projectId(process.argv[2] ?? '');
  assert.equal(process.argv[3], '--confirm-test-project-write');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-live-')));
  console.log('Test folder', root);
  const files = join(root, 'paper');
  await mkdir(files);
  const local = join(files, 'paper.tex');
  const store = new Store(join(root, 'state'), id);
  const remote = new Remote(join(store.dir, 'git'), id);
  const first = await remote.fetch();
  assert.deepEqual([...first.files.keys()].sort(), ['Overleaf-logo.jpg', 'main.tex', 'texMemo.cls']);
  const original = decode(await remote.read(first, 'main.tex'));
  assert(original.text.includes('Overleaf Memo Template'));
  console.log('before', first.branch, first.head);
  await writeFile(local, original.rawText);
  const b = binding(id, files);
  setPairs(b, [pair('paper.tex', 'main.tex')]);
  await store.withLock(() => store.save(b));
  const engine = new Engine(store, remote);
  assert.equal((await engine.run()).count, 0);
  const second = new Remote(join(root, 'other'), id);
  const other = await second.fetch();
  assert.equal(other.head, first.head);
  const mark = Date.now().toString(36);
  const localTag = '% Overleaf Sync ' + mark + ' - local edit';
  const cloudTag = '% Overleaf Sync ' + mark + ' - collaborator edit';
  await writeFile(local, localTag + '\n' + original.rawText);
  const normalPush = remote.push.bind(remote);
  remote.push = async (s, c) => {
    assert.equal(s.head, first.head);
    const update = await second.prepare(
      other,
      new Map([['main.tex', encode(original.text + '\n' + cloudTag + '\n', original)]]),
    );
    await second.push(other, update);
    console.log('collaborator', update);
    return normalPush(s, c);
  };
  let blocked = false;
  try {
    await engine.run();
  } catch (e) {
    blocked = !!(await store.config())?.pending;
    console.log('stale attempt', String(e));
  }
  remote.push = normalPush;
  if (!blocked) throw new Error('Expected Overleaf to reject the stale write; stop.');
  const result = await new Engine(store, remote).run();
  console.log(
    'retry',
    result.rows.map((r) => r.status),
    result.pushed,
    result.head,
  );
  const end = await second.fetch();
  const bytes = await second.read(end, 'main.tex');
  const text = decode(bytes).text;
  assert.equal(text, localTag + '\n' + original.text + '\n' + cloudTag + '\n');
  assert.equal(decode(await readFile(local)).text, text);
  assert.deepEqual(
    [...end.files].filter(([p]) => p !== 'main.tex'),
    [...first.files].filter(([p]) => p !== 'main.tex'),
  );
  const noop = await engine.run();
  assert(!noop.pushed && noop.count === 0);
  console.log('Verified', mark, 'both edits retained; other files unchanged; repeated sync is a no-op.');
}
run().catch((e) => {
  console.error(String(e));
  process.exitCode = 1;
});

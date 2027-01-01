import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CLOUD, type Outcome, type Request, type Snapshot } from '../../src/browser/protocol';
import { binding, pair as gitPair, Store } from '../src/store';
import { archiveForSwitch, inspectBindings } from '../src/bindings';
import { BindingGuard } from '../src/browser/transfer';
import { ConfigStore } from '../src/browser/mappings';
import { BrowserProject } from '../src/browser/project';
import { BrowserSync } from '../src/browser/sync';

vi.mock('vscode', () => ({ window: { showWarningMessage: async () => undefined } }));
vi.mock('../src/pairing', () => ({ pairing: async (_uri: unknown, info: {
  pairs: unknown[]; excluded: string[]; types: string[];
}) => ({ pairs: info.pairs, excluded: info.excluded, types: info.types }) }));
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test('a target project keeps its pairs, invalidates the old base and checks first after a reset', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'switch-browser-preview-')));
  dirs.push(root);
  const home = join(root, 'storage');
  const page: Snapshot = { projectId: 'a'.repeat(24), documentId: 'd'.repeat(24),
    editorEpoch: randomUUID(), generation: 0, text: 'common\n', blocked: '', server: 'match', path: 'a.tex' };
  const file = { path: page.path, documentId: page.documentId };
  const pair = { local: 'a.tex', ...file };
  const link = {
    connected: true, site: CLOUD, projectId: page.projectId, port: 1, scope: 'project' as const, dispose() {}, disconnect() {},
    async request(request: Request): Promise<Outcome> {
      if (request.kind === 'read') return { kind: 'page', snapshot: page };
      if (request.kind === 'catalog') return { kind: 'tree', projectId: page.projectId,
        files: [file], canOpen: true, excluded: 0 };
      if (request.kind === 'fetch') return { kind: 'copy', file, text: page.text, issue: '', active: false };
      throw Error('unexpected write');
    },
  };
  await writeFile(join(root, 'a.tex'), page.text);
  const store = new ConfigStore(home, root, page.projectId, CLOUD);
  await store.save(undefined, [pair], [], 'auto');
  const before = new BrowserSync(home, root, 'a.tex', link, () => undefined);
  expect((await before.check()).equal).toBe(true);
  await writeFile(join(root, 'a.tex'), 'local change\n');
  expect((await before.check()).base).toBeTruthy();

  const gitStore = new Store(home, page.projectId);
  const git = binding(page.projectId, root);
  const gitMapping = gitPair('a.tex', 'a.tex');
  git.pairs = [gitMapping];
  git.pending = { id: randomUUID(), time: Date.now(), head: 'head', mode: 'auto', manual: true,
    steps: [{ id: gitMapping.id, local: 'a.tex', cloud: 'a.tex',
      beforeLocal: 'common\n', beforeRemote: 'common\n', target: 'local change\n' }] };
  await mkdir(gitStore.dir, { recursive: true });
  await gitStore.save(git);
  const oldGit = (await inspectBindings(home)).bindings.find((entry) => entry.kind === 'git');
  expect(oldGit).toBeDefined();
  await archiveForSwitch(home, oldGit!);
  const retainedGit = await gitStore.config();
  expect(retainedGit?.pending).toBeUndefined();
  expect(retainedGit?.paused).toBe(true);
  expect(retainedGit?.pairs.map(({ local, cloud }) => ({ local, cloud }))).toEqual([{ local: 'a.tex', cloud: 'a.tex' }]);

  const guard = new BindingGuard(home, root, () => link.connected, true);
  const project = new BrowserProject(home, root, link,
    (local) => new BrowserSync(home, root, local, link, () => undefined, guard),
    {} as never, guard, () => {}, (work) => work());
  await project.check();
  const updated = await store.load();
  expect(updated?.mode).toBe('preview');
  expect(updated?.pairs).toEqual([pair]);
  expect(updated?.resetId).toBeTruthy();
  expect(project.model.rows[0]?.status).toBe('首次不同 · 请审阅');
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local change\n');
  expect(page.text).toBe('common\n');

  // The user may enable automatic mode later without a stable marker
  // unexpectedly resetting their choice on every reconnect.
  await store.save(updated, updated!.pairs, [], 'auto');
  const nextGuard = new BindingGuard(home, root, () => link.connected, true);
  const next = new BrowserProject(home, root, link,
    (local) => new BrowserSync(home, root, local, link, () => undefined, nextGuard),
    {} as never, nextGuard, () => {}, (work) => work());
  await next.check();
  expect((await store.load())?.mode).toBe('auto');

  // A later switch without a pending operation also invalidates the old
  // common version, even when this browser mapping already exists.
  await writeFile(join(root, 'a.tex'), page.text);
  const common = new BrowserSync(home, root, 'a.tex', link, () => undefined);
  expect((await common.check()).equal).toBe(true);
  await writeFile(join(root, 'a.tex'), 'second local change\n');
  expect((await common.scan(page, '')).plan.direction).toBe('push');
  const oldReset = (await store.load())?.resetId;
  const switching = new BindingGuard(home, root, () => link.connected, true, undefined, undefined, true);
  const changed = new BrowserProject(home, root, link,
    (local) => new BrowserSync(home, root, local, link, () => undefined, switching),
    {} as never, switching, () => {}, (work) => work(), true);
  await changed.check();
  expect((await store.load())?.resetId).not.toBe(oldReset);
  expect((await store.load())?.mode).toBe('preview');
  expect(changed.model.rows[0]?.status).toBe('首次不同 · 请审阅');
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('second local change\n');
});

test('first project pairing after switching saves a single preview binding', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'switch-new-browser-')));
  dirs.push(root);
  const home = join(root, 'storage');
  await writeFile(join(root, 'a.tex'), 'local\n');
  const file = { path: 'a.tex', documentId: 'd'.repeat(24) };
  const link = {
    connected: true, site: CLOUD, projectId: 'a'.repeat(24), port: 1, scope: 'project' as const, dispose() {}, disconnect() {},
    async request(request: Request): Promise<Outcome> {
      if (request.kind === 'catalog') return { kind: 'tree', projectId: 'a'.repeat(24),
        files: [file], canOpen: true, excluded: 0 };
      if (request.kind === 'fetch') return { kind: 'copy', file, text: 'web\n', issue: '', active: false };
      throw Error('unexpected write');
    },
  };
  const guard = new BindingGuard(home, root, () => link.connected, true);
  const project = new BrowserProject(home, root, link,
    (local) => new BrowserSync(home, root, local, link, () => undefined, guard),
    {} as never, guard, () => {}, (work) => work(), true);
  await project.check();
  const saved = await new ConfigStore(home, root, 'a'.repeat(24), CLOUD).load();
  expect(saved?.mode).toBe('preview');
  expect(saved?.pairs).toEqual([{ local: 'a.tex', ...file }]);
  expect(project.model.rows[0]?.status).toBe('首次不同 · 请审阅');
});

test('single-file switching rechecks against a new baseline', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'switch-single-browser-')));
  dirs.push(root);
  const home = join(root, 'storage');
  const page: Snapshot = { projectId: 'a'.repeat(24), documentId: 'd'.repeat(24),
    editorEpoch: randomUUID(), generation: 0, text: 'common\n', blocked: '', server: 'match', path: 'a.tex' };
  const link = { connected: true, site: CLOUD, request: async (_request: Request): Promise<Outcome> =>
    ({ kind: 'page', snapshot: page }) };
  await writeFile(join(root, 'a.tex'), page.text);
  const old = new BrowserSync(home, root, 'a.tex', link, () => undefined);
  expect((await old.check()).equal).toBe(true);
  await writeFile(join(root, 'a.tex'), 'local\n');

  const guard = new BindingGuard(home, root, () => true, false, undefined, undefined, true);
  const sync = new BrowserSync(home, root, 'a.tex', link, () => undefined, guard);
  expect((await sync.check()).base).toBeTruthy();
  expect(await guard.prepare(CLOUD, page.projectId, 'single')).toEqual([]);
  await guard.activate(CLOUD, page.projectId);
  const fresh = await sync.check();
  expect(fresh.base).toBeUndefined();
  expect(fresh.state).toBe('首次待对齐');
  expect(await readFile(join(root, 'a.tex'), 'utf8')).toBe('local\n');
});

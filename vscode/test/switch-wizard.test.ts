import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const ui = vi.hoisted(() => ({
  choice: '取消',
  warnings: [] as string[],
  input: '',
  modePrompt: false,
}));
vi.mock('vscode', () => ({
  window: {
    showQuickPick: async (items: unknown[]) => {
      if (typeof items[0] === 'string') return items[0];
      ui.modePrompt = true;
      return (items as { key: string }[]).find((item) => item.key === 'auto');
    },
    showInputBox: async () => ui.input,
    showWarningMessage: async (message: string, _options: unknown, ...actions: string[]) => {
      ui.warnings.push(message);
      return ui.choice === 'ALL' ? actions[0] : ui.choice;
    },
    showInformationMessage: async () => undefined,
    withProgress: async (_options: unknown, fn: () => Promise<unknown>) => fn(),
  },
  ProgressLocation: { Notification: 1 },
}));
vi.mock('../src/pairing', () => ({
  pairing: async (_uri: unknown, data: { pairs: unknown[]; types: string[] }) =>
    ({ pairs: data.pairs, types: data.types }),
}));

import { connect } from '../src/wizard';
import { ConfigStore } from '../src/browser/mappings';
import { CLOUD, SITE } from '../../src/browser/protocol';
import { binding, browserDir, pair, serialize, Store } from '../src/store';
import { archiveForSwitch, gitResetId, inspectBindings } from '../src/bindings';
import { Remote } from '../src/git';

const project = '1'.repeat(24), documentId = '3'.repeat(24), other = '4'.repeat(24);
const temps: string[] = [];
beforeEach(() => { ui.choice = '取消'; ui.warnings = []; ui.input = project; ui.modePrompt = false; });
afterEach(async () => { vi.restoreAllMocks(); for (const path of temps.splice(0)) await rm(path, { recursive: true, force: true }); });

async function fixture(site = CLOUD, pendingProject = project) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'switch-wizard-')));
  temps.push(temp);
  const root = join(temp, 'paper'), home = join(temp, 'storage');
  await mkdir(root);
  await writeFile(join(root, 'a.tex'), 'local current');
  const config = new ConfigStore(home, root, pendingProject, site);
  const saved = await config.save(undefined, [{ local: 'a.tex', path: 'a.tex', documentId }], [], 'auto');
  const pending = serialize({ id: randomUUID(), time: 1679999999000, site, root, local: 'a.tex',
    raw: 'local current', page: { projectId: pendingProject, documentId, path: 'a.tex', text: 'remote current' },
    direction: 'push', target: 'local current' });
  await writeFile(join(browserDir(home, root), 'pending.json'), pending);
  const store = new Store(home, project);
  const previous = binding(project, root);
  previous.paused = true;
  previous.mode = 'auto';
  previous.pairs = [{ ...pair('a.tex', 'a.tex'), base: 'old base', verified: 10, revision: 'old revision' }];
  await mkdir(store.dir, { recursive: true });
  await store.save(previous);
  return { home, root, config, saved, pending, store, previous };
}

const context = { extensionUri: {}, secrets: { get: async () => undefined } } as never;
test('canceling a switch preserves browser pending and the old Git binding', async () => {
  const f = await fixture();
  const before = await readFile(join(f.store.dir, 'binding.json'), 'utf8');
  await expect(connect(context, f.home, f.root)).resolves.toBeUndefined();
  expect(ui.warnings).toContain('上次同步结果仍待核验');
  expect(await readFile(join(browserDir(f.home, f.root), 'pending.json'), 'utf8')).toBe(f.pending);
  expect(await readFile(join(f.store.dir, 'binding.json'), 'utf8')).toBe(before);
  expect(await f.config.load()).toEqual(f.saved);
});

test('confirmed browser switch retains mappings and puts the existing automatic Git binding into fresh preview', async () => {
  const f = await fixture();
  ui.choice = '归档未决记录并切换连接方式';
  const result = await connect(context, f.home, f.root);
  expect(result).toMatchObject({ root: f.root, mode: 'preview', paused: false, pairs: [{ local: 'a.tex', cloud: 'a.tex' }] });
  expect(result?.generation).not.toBe(f.previous.generation);
  expect(result?.pairs[0]?.id).toBe(f.previous.pairs[0]?.id);
  expect(result?.pairs[0]?.draftId).toBeTruthy();
  expect(result?.pairs[0]).not.toHaveProperty('base');
  expect(result?.pairs[0]).not.toHaveProperty('verified');
  expect((await f.config.load())?.pairs).toEqual(f.saved.pairs);
  expect((await f.config.load())?.mode).toBe('preview');
  expect(await readFile(join(f.root, 'a.tex'), 'utf8')).toBe('local current');
  await expect(readFile(join(browserDir(f.home, f.root), 'pending.json'), 'utf8')).rejects.toThrow();
  const archived = await readdir(join(browserDir(f.home, f.root), 'released-bindings'));
  expect(await readFile(join(browserDir(f.home, f.root), 'released-bindings', archived[0]!), 'utf8')).toBe(f.pending);
  expect(await gitResetId(f.home, f.root)).toBe('');
  expect(await f.store.config()).toEqual(result);
});

test('a different project or site is not archived to switch the current Git project', async () => {
  const f = await fixture(SITE, other);
  ui.choice = '归档未决记录并切换连接方式';
  await expect(connect(context, f.home, f.root)).rejects.toThrow(/其他浏览器项目/);
  expect(ui.warnings).not.toContain('上次同步结果仍待核验');
  expect(await readFile(join(browserDir(f.home, f.root), 'pending.json'), 'utf8')).toBe(f.pending);
  expect(await f.store.config()).toEqual(f.previous);
});

test('both sources pending prevents either record being implicitly archived', async () => {
  const f = await fixture();
  f.previous.pending = { id: randomUUID(), time: Date.now(), head: 'head', mode: 'auto', manual: true,
    steps: [{ id: f.previous.pairs[0]!.id, local: 'a.tex', cloud: 'a.tex', beforeLocal: 'a',
      beforeRemote: 'b', target: 'c' }] };
  await f.store.save(f.previous);
  ui.choice = '归档未决记录并切换连接方式';
  await expect(connect(context, f.home, f.root)).rejects.toThrow(/其他待核验/);
  expect(await readFile(join(browserDir(f.home, f.root), 'pending.json'), 'utf8')).toBe(f.pending);
  expect((await f.store.config())?.pending).toEqual(f.previous.pending);
});

test('an explicit active-browser switch with no pending converts an already configured Git binding to preview', async () => {
  const f = await fixture();
  await rm(join(browserDir(f.home, f.root), 'pending.json'));
  const result = await connect(context, f.home, f.root, undefined, undefined, project);
  expect(ui.warnings).toEqual([]);
  expect(result?.mode).toBe('preview');
  expect(result?.paused).toBe(false);
  expect(result?.pairs[0]).not.toHaveProperty('base');
  expect(result?.pairs[0]?.id).toBe(f.previous.pairs[0]?.id);
  expect(result?.pairs[0]?.draftId).toBeTruthy();
  expect((await f.config.load())?.pairs).toEqual(f.saved.pairs);
});

test('a disconnected browser mapping prompts before reopening an old automatic Git binding in preview', async () => {
  const f = await fixture();
  await rm(join(browserDir(f.home, f.root), 'pending.json'));
  await expect(connect(context, f.home, f.root)).resolves.toBeUndefined();
  expect(ui.warnings).toContain('此项目保留了浏览器配对，先以仅检查模式连接 Git？');
  expect(await f.store.config()).toEqual(f.previous);
  ui.choice = '仅检查并继续';
  const result = await connect(context, f.home, f.root);
  expect(result).toMatchObject({ mode: 'preview', paused: false, pairs: [{ id: f.previous.pairs[0]!.id }] });
  expect(result?.pairs[0]).not.toHaveProperty('base');
  expect(result?.pairs[0]?.draftId).toBeTruthy();
  expect((await f.config.load())?.pairs).toEqual(f.saved.pairs);
});

test('first Git connection to the same browser project starts in preview without offering automatic mode', async () => {
  const f = await fixture();
  await rm(join(browserDir(f.home, f.root), 'pending.json'));
  await rm(join(f.store.dir, 'binding.json'));
  const head = 'a'.repeat(40);
  const fetch = vi.spyOn(Remote.prototype, 'fetch').mockResolvedValue({
    head, branch: 'main', files: new Map([['a.tex', { mode: '100644', oid: 'b'.repeat(40) }]]),
  });
  vi.spyOn(Remote.prototype, 'fetchedHead').mockResolvedValue(head);
  ui.choice = 'ALL';
  const result = await connect(context, f.home, f.root);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(ui.modePrompt).toBe(false);
  expect(result).toMatchObject({ mode: 'preview', paused: false, pairs: [{ local: 'a.tex', cloud: 'a.tex' }] });
  expect((await f.config.load())?.pairs).toEqual(f.saved.pairs);
  expect(await readFile(join(f.root, 'a.tex'), 'utf8')).toBe('local current');
});

test('a Git pending record remains available to recover even when a browser mapping exists', async () => {
  const f = await fixture();
  await rm(join(browserDir(f.home, f.root), 'pending.json'));
  f.previous.pending = { id: randomUUID(), time: Date.now(), head: 'head', mode: 'auto', manual: true,
    steps: [{ id: f.previous.pairs[0]!.id, local: 'a.tex', cloud: 'a.tex', beforeLocal: 'a',
      beforeRemote: 'b', target: 'c' }] };
  await f.store.save(f.previous);
  ui.choice = '恢复同步';
  const result = await connect(context, f.home, f.root);
  expect(ui.warnings).toContain('此项目在当前目录已暂停。是否恢复同步？');
  expect(result?.pending).toEqual(f.previous.pending);
  expect(result?.paused).toBe(false);
  expect(result?.mode).toBe('auto');
});

test('a different project reset marker does not silently unpause or reset the selected Git binding', async () => {
  const f = await fixture(SITE, other);
  const source = (await inspectBindings(f.home)).bindings.find((r) =>
    r.kind === 'browser' && r.projectId === other && !!r.pendingSummary)!;
  await archiveForSwitch(f.home, source);
  expect(await gitResetId(f.home, f.root)).toBeTruthy();
  ui.choice = '保持暂停';
  const result = await connect(context, f.home, f.root);
  expect(ui.warnings).toContain('此项目在当前目录已暂停。是否恢复同步？');
  expect(result).toEqual(f.previous);
  expect(await f.store.config()).toEqual(f.previous);
  expect(await gitResetId(f.home, f.root)).toBeTruthy();
});

test('a legacy directory-only reset marker does not silently unpause an existing Git binding', async () => {
  const f = await fixture();
  await rm(join(browserDir(f.home, f.root), 'pending.json'));
  await f.config.restore(f.saved, undefined);
  await writeFile(join(browserDir(f.home, f.root), 'reset.json'), serialize({ id: randomUUID(), projects: {} }));
  ui.choice = '保持暂停';
  const result = await connect(context, f.home, f.root);
  expect(ui.warnings).toContain('此项目在当前目录已暂停。是否恢复同步？');
  expect(result).toEqual(f.previous);
  expect(await f.store.config()).toEqual(f.previous);
});

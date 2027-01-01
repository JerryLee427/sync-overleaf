import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CLOUD, SITE, type Choice, type Request, type Scope, type Snapshot, type Target } from '../../src/browser/protocol';
import { automaticBindings } from '../src/browser/automatic';
import { BrowserUI, type BrowserModel } from '../src/browser/ui';
import { ConfigStore } from '../src/browser/mappings';
import { inspectBindings, resetBinding } from '../src/bindings';
import { binding, browserDir, serialize, Store } from '../src/store';

const transport = vi.hoisted(() => ({ listen: vi.fn(), trusted: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('../src/browser/transport', () => ({ listen: transport.listen, hasBrowserTrust: transport.trusted }));
vi.mock('vscode', () => ({
  workspace: { textDocuments: [] },
  window: { showInformationMessage: confirm, showWarningMessage: confirm, showErrorMessage: confirm },
}));

const dirs: string[] = [];
afterEach(async () => {
  transport.listen.mockReset();
  transport.trusted.mockReset();
  confirm.mockReset();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-auto-')));
  dirs.push(root);
  const home = join(root, 'storage');
  const page: Snapshot = {
    projectId: 'a'.repeat(24), documentId: 'b'.repeat(24), path: 'main.tex',
    editorEpoch: randomUUID(), generation: 0, text: 'web\n', blocked: '', server: 'match',
  };
  const target: Choice = { site: CLOUD, projectId: page.projectId, scope: 'project' };
  const mapping = new ConfigStore(home, root, page.projectId, CLOUD);
  await writeFile(join(root, 'main.tex'), 'local\n');
  await mapping.save(undefined, [{ local: 'main.tex', path: page.path, documentId: page.documentId }], [], 'auto');
  return { root, home, page, target, mapping };
}

function fakeTransport(page: Snapshot) {
  const requests: Request[] = [];
  const options: { paused: boolean; targets: Target[]; scopes: readonly Scope[];
    confirm: (choice: Choice, sas: string) => Promise<boolean> }[] = [];
  const sessions: { activate: () => void; drop: (manual?: boolean) => void }[] = [];
  transport.trusted.mockResolvedValue(true);
  transport.listen.mockImplementation(async (ready, closed, scopes, config) => {
    let connected = false;
    const drop = (manual = false) => { connected = false; closed(false, manual); };
    const link = {
      get connected() { return connected; },
      port: 1, site: CLOUD, scope: 'project', projectId: page.projectId,
      dispose: () => drop(),
      disconnect: () => drop(true),
      async request(request: Request) {
        requests.push(request);
        const file = { path: page.path, documentId: page.documentId };
        if (request.kind === 'catalog') return { kind: 'tree', projectId: page.projectId,
          files: [file], canOpen: true, excluded: 0 };
        if (request.kind === 'fetch') return { kind: 'copy', file, text: page.text, issue: '', active: false };
        throw Error('Unexpected request ' + request.kind);
      },
    };
    options.push({ ...config, scopes });
    sessions.push({ activate: () => { connected = true; ready(); }, drop });
    return link;
  });
  return { requests, options, sessions };
}

test('automatic attachment compares saved mappings without a prompt or content write', async () => {
  const { root, home, page, target, mapping } = await fixture();
  const { requests, options, sessions } = fakeTransport(page);
  let model: BrowserModel | undefined;
  const browser = new BrowserUI(home, {} as never, (next) => { model = next; },
    { get: async () => undefined, store: async () => {} }, () => root);
  try {
    await browser.refreshAutomatic(root, () => true);
    expect(browser.active).toBe(false);
    expect(model?.state).toBe('等待打开对应项目');
    expect(await options[0]!.confirm({ ...target, site: SITE }, '')).toBe(false);
    expect(await options[0]!.confirm(target, '')).toBe(true);
    sessions[0]!.activate();
    await vi.waitFor(() => expect(model?.project?.checked).toBeTypeOf('number'));
    expect(requests.map((request) => request.kind)).toEqual(['catalog', 'fetch']);
    expect(model?.project?.mode).toBe('自动双向');
    expect(await readFile(join(root, 'main.tex'), 'utf8')).toBe('local\n');
    expect((await mapping.load())?.mode).toBe('auto');
    expect(confirm).not.toHaveBeenCalled();
    sessions[0]!.drop();
    expect(model?.state).toBe('等待打开对应项目');
    expect(model?.detail).toContain('上次检查');
    await browser.refreshAutomatic(root, () => true);
    expect(await options[1]!.confirm(target, '')).toBe(true);
  } finally {
    browser.dispose();
  }
});

test('either explicit disconnect requires a new user action within this window', async () => {
  const { root, home, page, target } = await fixture();
  const { options, sessions } = fakeTransport(page);
  const trust = { get: async () => undefined, store: async () => {} };
  const browser = new BrowserUI(home, {} as never, () => {}, trust, () => root);
  try {
    await browser.refreshAutomatic(root, () => true);
    expect(await options[0]!.confirm(target, '')).toBe(true);
    sessions[0]!.activate();
    await vi.waitFor(() => expect(browser.working).toBe(false));
    browser.disconnect(root);
    await browser.refreshAutomatic(root, () => true);
    expect(options[1]?.paused).toBe(true);
    expect(await options[1]!.confirm(target, '')).toBe(false);
    expect(await options[1]!.confirm({ ...target, resume: true }, '')).toBe(true);
    sessions[1]!.activate();
    await vi.waitFor(() => expect(browser.working).toBe(false));
    sessions[1]!.drop(true);
    await browser.refreshAutomatic(root, () => true);
    expect(options[2]?.paused).toBe(true);
    expect(await options[2]!.confirm(target, '')).toBe(false);
    expect(await browser.resume(root)).toBe(true);
    await browser.refreshAutomatic(root, () => true);
    expect(await options[3]!.confirm(target, '')).toBe(true);
  } finally {
    browser.dispose();
  }
});

test('project recovery offers only the authenticated project and preserves its mode', async () => {
  const { root, home, page, mapping } = await fixture();
  const { options, sessions, requests } = fakeTransport(page);
  let model: BrowserModel | undefined;
  const browser = new BrowserUI(home, {} as never, (next) => { model = next; },
    { get: async () => undefined, store: async () => {} }, () => root);
  const saved = await mapping.load();
  try {
    await browser.connect(root, true);
    expect(options[0]?.scopes).toEqual(['project', 'single']);
    sessions[0]!.activate();
    await vi.waitFor(() => expect(model?.project?.checked).toBeTypeOf('number'));
    await browser.reconnect(root);
    expect(options[1]?.scopes).toEqual(['project']);
    expect(options[1]?.targets).toEqual([{ site: CLOUD, projectId: page.projectId }]);
    sessions[1]!.activate();
    await vi.waitFor(() => expect(model?.project?.checked).toBeTypeOf('number'));
    expect(await mapping.load()).toEqual(saved);
    expect(requests.map((request) => request.kind)).toEqual(['catalog', 'fetch', 'catalog', 'fetch']);
    expect(model?.project?.mode).toBe('自动双向');
  } finally {
    browser.dispose();
  }
});

test('an offer cannot attach after its binding is removed or the window context changes', async () => {
  const { root, home, target, page } = await fixture();
  const { requests, options } = fakeTransport(page);
  const browser = new BrowserUI(home, {} as never, () => {},
    { get: async () => undefined, store: async () => {} }, () => root);
  let allowed = true;
  try {
    await browser.refreshAutomatic(root, () => allowed);
    allowed = false;
    expect(await options[0]!.confirm(target, '')).toBe(false);
    allowed = true;
    await resetBinding(home, (await inspectBindings(home)).bindings[0]!);
    expect(await options[0]!.confirm(target, '')).toBe(false);
    await browser.refreshAutomatic(root, () => allowed);
    expect(transport.listen).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
  } finally {
    browser.dispose();
  }
});

test('a dormant Git binding leaves the original browser project available for pending review', async () => {
  const { root, home, page } = await fixture();
  await new ConfigStore(home, root, 'c'.repeat(24), CLOUD).save(undefined, [], [], 'preview');
  const store = new Store(home, page.projectId);
  await mkdir(store.dir, { recursive: true });
  const git = binding(page.projectId, root);
  await store.save({ ...git, paused: true });
  const pendingPath = join(browserDir(home, root), 'pending.json');
  const pending = serialize({ id: randomUUID(), time: Date.now(), site: CLOUD, root, local: 'main.tex',
    raw: 'local\n', page, direction: 'push', target: 'local\n' });
  await writeFile(pendingPath, pending);
  const offered = await automaticBindings(home, root);
  expect(offered.map((item) => item.projectId)).toEqual([page.projectId]);
  expect(offered[0]?.pendingSummary).toBeDefined();
  const { options, sessions, requests } = fakeTransport(page);
  let model: BrowserModel | undefined;
  const browser = new BrowserUI(home, {} as never, (next) => { model = next; },
    { get: async () => undefined, store: async () => {} }, () => root);
  try {
    await browser.refreshAutomatic(root, () => true);
    expect(await options[0]!.confirm({ site: CLOUD, projectId: page.projectId, scope: 'project' }, '')).toBe(true);
    sessions[0]!.activate();
    await vi.waitFor(() => expect(model?.project?.rows[0]?.kind).toBe('hold'));
    expect(requests.map((request) => request.kind)).toEqual(['catalog', 'fetch']);
    expect(confirm).not.toHaveBeenCalled();
  } finally {
    browser.dispose();
  }
  expect(await readFile(pendingPath, 'utf8')).toBe(pending);
  await store.save({ ...git, paused: false });
  expect(await automaticBindings(home, root)).toEqual([]);
});

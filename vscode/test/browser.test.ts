import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { WebSocket } from 'ws';
import { BrowserSync } from '../src/browser/sync';
import { hasBrowserTrust, listen } from '../src/browser/transport';
import { probe, type Candidate, type Choice } from '../../src/browser/client';
import { credential } from '../../src/browser/channel';
import {
  VERSION,
  EXTENSION_ID,
  SITE,
  CLOUD,
  SOCKET_PATH,
  HEALTH_PATH,
  HEALTH_VERSION_HEADER,
  type Request,
  type Snapshot,
  type Outcome,
} from '../../src/browser/protocol';
import { binding, browserDir, Store, withLock } from '../src/store';
import { ConfigStore } from '../src/browser/mappings';
import { BindingGuard, bindingConflicts } from '../src/browser/transfer';
import { listBindings } from '../src/bindings';
import { sha } from '../src/local';

const prompts = vi.hoisted(() => ({ answer: '解除旧绑定并继续' as string | undefined, messages: [] as string[] }));
vi.mock('vscode', () => ({ window: { showWarningMessage: async (message: string) => {
  prompts.messages.push(message);
  return prompts.answer;
} } }));

const dirs: string[] = [];
// The tests below exercise the text and recovery engine. Binding races are
// exercised separately with actual BindingGuard records.
const verifiedBinding = { verify: async () => {} };
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  prompts.answer = '解除旧绑定并继续';
  prompts.messages = [];
});
async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tex-sample-')));
  dirs.push(root);
  const file = join(root, 'a.tex'),
    home = join(root, 'data');
  await writeFile(file, 'one\r\nLOCAL\r\n');
  const page: Snapshot = {
    projectId: 'a'.repeat(24),
    documentId: 'd'.repeat(24),
    editorEpoch: randomUUID(),
    generation: 0,
    text: 'one\nremote\n',
    blocked: '',
    server: 'match',
    path: 'main.tex',
  };
  const editor = { version: 2, dirty: false, text: 'one\nLOCAL\n' };
  let writes = 0;
  const link = {
    connected: true,
    async request(req: Request): Promise<Outcome> {
      if (req.kind === 'read') return { kind: 'page', snapshot: { ...page } };
      writes++;
      return { kind: 'uncertain' };
    },
  };
  const create = () => new BrowserSync(home, root, 'a.tex', link, () => editor, verifiedBinding);
  return { file, root, home, editor, page, link, create, sync: create(), writes: () => writes };
}
test.each([
  'dirty',
  'version',
  'text',
  'disk',
  'generation',
  'editorEpoch',
  'documentId',
  'projectId',
  'path',
  'blocked',
  'server',
] as const)('refuse stale %s before a transaction', async (key) => {
  const { file, editor, page, sync, writes } = await setup();
  const prev = await sync.check();
  if (key === 'dirty') editor.dirty = true;
  else if (key === 'version') editor.version++;
  else if (key === 'text') editor.text = 'other';
  else if (key === 'disk') await writeFile(file, 'one\nLOCAL\n');
  else if (key === 'generation') page.generation++;
  else if (key === 'server') page.server = 'different';
  else page[key] += 'changed';
  await expect(sync.apply(prev, 'push', () => {})).rejects.toThrow();
  expect(writes()).toBe(0);
  expect(await sync.backups()).toHaveLength(0);
});
test('pending survives restart and blocks Git, mismatched document and repeated send', async () => {
  const { sync, home, root, create, page, writes } = await setup();
  await expect(sync.apply(await sync.check(), 'push', () => {})).rejects.toThrow(/待核验/);
  const copy = create();
  const p = await copy.check();
  expect(p.canArchive).toBe(true);
  const backup = await copy.backup((await copy.backups())[0]!);
  expect(backup.raw).toBe('one\r\nLOCAL\r\n');
  expect(backup.page).toEqual(page);
  expect(backup.target).toBe('one\nLOCAL\n');
  const git = new Store(home, page.projectId);
  await expect(git.withWorkspace(root, async () => {})).rejects.toThrow(/待核验/);
  await expect(copy.apply(p, 'push', () => {})).rejects.toThrow();
  page.documentId = '9'.repeat(24);
  expect((await create().check()).canArchive).toBe(false);
  page.documentId = backup.page.documentId;
  await copy.archive(p);
  expect((await copy.check()).hold).toBeUndefined();
  expect(writes()).toBe(1);
  expect(await copy.backups()).toHaveLength(1);
});
test('reject full replacement, retain local disk, serialize writers', async () => {
  const { file, editor, page, sync, writes } = await setup();
  editor.text = 'abc';
  page.text = 'xyz';
  await writeFile(file, editor.text);
  const p = await sync.check();
  await withLock(sync.dir, async () => {
    await expect(sync.check()).rejects.toThrow(/窗口/);
  });
  await expect(sync.apply(p, 'push', () => {})).rejects.toThrow(/整篇/);
  expect(writes()).toBe(0);
  expect(await readFile(file, 'utf8')).toBe('abc');
});
test('manual merge backs up both originals and verifies the new text on both sides', async () => {
  const { file, home, root, page, link } = await setup();
  link.request = async (req: Request): Promise<Outcome> => {
    if (req.kind === 'read') return { kind: 'page', snapshot: { ...page } };
    if (req.kind !== 'apply') throw Error('unexpected');
    for (const change of [...req.patch.changes].reverse()) {
      expect(page.text.slice(change.from, change.to)).toBe(change.expectedDeleted);
      page.text = page.text.slice(0, change.from) + change.insert + page.text.slice(change.to);
    }
    page.generation++;
    return { kind: 'submitted' };
  };
  const sync = new BrowserSync(home, root, 'a.tex', link, () => undefined, verifiedBinding);
  const before = await sync.check();
  await sync.applyMerged(before, 'one\nLOCAL\nremote\n', () => {});
  expect(await readFile(file, 'utf8')).toBe('one\r\nLOCAL\r\nremote\r\n');
  expect(page.text).toBe('one\nLOCAL\nremote\n');
  const backup = await sync.backup((await sync.backups())[0]!);
  expect(backup.direction).toBe('merge');
  expect(backup.raw).toBe('one\r\nLOCAL\r\n');
  expect(backup.page.text).toBe('one\nremote\n');
  expect((await sync.check()).equal).toBe(true);
  expect((await sync.check()).hold).toBeUndefined();
});
test('manual merge retains both originals when the webpage receipt is uncertain and never resends', async () => {
  const { file, home, root, page, link } = await setup();
  let sends = 0;
  link.request = async (req: Request): Promise<Outcome> => {
    if (req.kind === 'read') return { kind: 'page', snapshot: { ...page } };
    if (req.kind === 'apply') { sends++; return { kind: 'uncertain' }; }
    throw Error('unexpected');
  };
  const sync = new BrowserSync(home, root, 'a.tex', link, () => undefined, verifiedBinding);
  await expect(sync.applyMerged(await sync.check(), 'one\nLOCAL\nremote\n', () => {})).rejects.toThrow(/待核验/);
  expect(await readFile(file, 'utf8')).toBe('one\r\nLOCAL\r\n');
  expect((await sync.check()).hold).toBeDefined();
  await expect(sync.applyMerged(await sync.check(), 'one\nLOCAL\nremote\n', () => {})).rejects.toThrow();
  expect(sends).toBe(1);
});
test('manual merge refuses remote changes after review before touching either file', async () => {
  const { file, page, sync, writes } = await setup();
  const before = await sync.check();
  page.generation++;
  await expect(sync.applyMerged(before, 'one\nLOCAL\nremote\n', () => {})).rejects.toThrow();
  expect(await readFile(file, 'utf8')).toBe('one\r\nLOCAL\r\n');
  expect(writes()).toBe(0);
});
test('manual merge leaves a pending receipt when local content changes after the webpage write', async () => {
  const { file, home, root, page, link } = await setup();
  link.request = async (req: Request): Promise<Outcome> => {
    if (req.kind === 'read') return { kind: 'page', snapshot: { ...page } };
    if (req.kind !== 'apply') throw Error('unexpected');
    for (const change of [...req.patch.changes].reverse())
      page.text = page.text.slice(0, change.from) + change.insert + page.text.slice(change.to);
    page.generation++;
    await writeFile(file, 'concurrent local edit\n');
    return { kind: 'submitted' };
  };
  const sync = new BrowserSync(home, root, 'a.tex', link, () => undefined, verifiedBinding);
  await expect(sync.applyMerged(await sync.check(), 'one\nLOCAL\nremote\n', () => {})).rejects.toThrow(/网页已写入/);
  expect(page.text).toBe('one\nLOCAL\nremote\n');
  expect(await readFile(file, 'utf8')).toBe('concurrent local edit\n');
  expect((await sync.check()).hold).toBeDefined();
  expect(await sync.backups()).toHaveLength(1);
});
test('restore candidate can be applied even when current two sides were already equal', async () => {
  const { file, home, root, page, link } = await setup();
  page.text = 'one\nLOCAL\n';
  link.request = async (req: Request): Promise<Outcome> => {
    if (req.kind === 'read') return { kind: 'page', snapshot: { ...page } };
    if (req.kind !== 'apply') throw Error('unexpected');
    for (const change of [...req.patch.changes].reverse())
      page.text = page.text.slice(0, change.from) + change.insert + page.text.slice(change.to);
    page.generation++;
    return { kind: 'submitted' };
  };
  const sync = new BrowserSync(home, root, 'a.tex', link, () => undefined, verifiedBinding);
  const current = await sync.check();
  expect(current.equal).toBe(true);
  await sync.applyMerged(current, 'one\nLOCAL restored\n', () => {});
  expect(page.text).toBe('one\nLOCAL restored\n');
  expect(await readFile(file, 'utf8')).toBe('one\r\nLOCAL restored\r\n');
});
test('a same-site project guard blocks a concurrent browser write before submission', async () => {
  const { home, page, sync, writes } = await setup();
  const prev = await sync.check();
  const project = join(home, 'project-guard', sha(JSON.stringify([SITE, page.projectId])));
  await withLock(project, async () => {
    await expect(sync.apply(prev, 'push', () => {})).rejects.toThrow(/窗口/);
  });
  expect(writes()).toBe(0);
  expect(await sync.backups()).toHaveLength(0);
});
function memoryTrust() {
  const map = new Map<string, string>();
  return {
    map,
    get: async (key: string) => map.get(key),
    store: async (key: string, value: string) => { map.set(key, value); },
  };
}

const ownProject = 'a'.repeat(24);

function network(site = SITE, scope: Choice['scope'] = 'project') {
  class BrowserSocket extends WebSocket {
    constructor(url: string) { super(url, { origin: 'chrome-extension://' + EXTENSION_ID }); }
  }
  vi.stubGlobal('WebSocket', BrowserSocket);
  const browser = memoryTrust(), vscode = memoryTrust();
  const choice = { site, projectId: ownProject, scope };
  const options = { label: '论文', manual: true, targets: [choice], store: vscode, trustKey: 'dir',
    confirm: vi.fn(async (_choice: Choice, _comparison: string) => true),
  };
  return { browser, vscode, choice, options };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

async function certify(
  link: Awaited<ReturnType<typeof listen>>, n: ReturnType<typeof network>,
  confirmation: (comparison: string) => Promise<boolean> = async () => true,
  handle: (request: Request) => Promise<Outcome> = async () => ({ kind: 'ok' }),
) {
  const candidate = await probe(link.port, n.browser);
  expect(candidate).toBeDefined();
  await candidate!.connect(n.choice, confirmation, handle, () => {});
  return candidate!;
}

test.each(['site', 'other-extension', 'route', 'version'])(
  'reject incompatible WebSocket %s before an active session',
  async (scenario) => {
    const n = network();
    const ready = vi.fn();
    const link = await listen(ready, () => {}, ['project'], n.options);
    try {
      const origin =
        scenario === 'site' ? SITE :
        'chrome-extension://' + (scenario === 'other-extension' ? 'c'.repeat(32) : EXTENSION_ID);
      const path = scenario === 'route' ? '/wrong' : SOCKET_PATH;
      const client = new WebSocket('ws://127.0.0.1:' + link.port + path, { origin });
      const received: unknown[] = [];
      await new Promise<void>((resolve) => {
        client.on('error', () => {});
        client.on('close', () => resolve());
        client.on('message', (wire) => {
          received.push(JSON.parse(wire.toString()));
          client.send(JSON.stringify({ kind: 'key', version: VERSION - 1 }));
        });
      });
      expect(received).toEqual(scenario === 'version' ? [
        { kind: 'hello', version: VERSION, commitment: expect.any(String) },
      ] : []);
      expect(ready).not.toHaveBeenCalled();
      expect(link.connected).toBe(false);
    } finally {
      link.dispose();
    }
  },
);

test.each([
  [SITE, 'project'],
  [SITE, 'single'],
  [CLOUD, 'project'],
  [CLOUD, 'single'],
] as const)('confirms and binds both ends to %s / %s', async (site, scope) => {
  const n = network(site, scope), ready = vi.fn(), onComparison = vi.fn();
  const link = await listen(ready, () => {}, [scope], { ...n.options, onComparison });
  const snapshot: Snapshot = {
    projectId: ownProject, documentId: 'd'.repeat(24), path: 'main.tex',
    editorEpoch: randomUUID(), generation: 0, blocked: '', text: '论文\n', server: 'match',
  };
  try {
    const compare = vi.fn(async (comparison: string) => {
      expect(n.options.confirm).not.toHaveBeenCalled();
      expect(ready).not.toHaveBeenCalled();
      expect(n.vscode.map.size).toBe(0);
      expect(n.browser.map.size).toBe(0);
      expect(comparison).toMatch(/^[0-9A-F]{5} [0-9A-F]{5}$/);
      expect(onComparison).toHaveBeenCalledWith(comparison);
      return true;
    });
    const candidate = await certify(link, n, compare, async () => ({ kind: 'page', snapshot }));
    expect(ready).toHaveBeenCalledOnce();
    expect(link.connected).toBe(true);
    expect(candidate.connected).toBe(true);
    expect(link.site).toBe(site);
    expect(link.projectId).toBe(ownProject);
    expect(link.scope).toBe(scope);
    expect(n.options.confirm).toHaveBeenCalledWith(n.choice, compare.mock.calls[0]![0]);
    expect(await hasBrowserTrust(n.vscode, n.options.trustKey)).toBe(scope === 'project');
    expect(n.browser.map.size).toBe(scope === 'project' ? 1 : 0);
    if (scope === 'single') expect(() => link.request({ kind: 'catalog' })).toThrow(/仅允许操作/);
    expect(await link.request({ kind: 'read' })).toEqual({ kind: 'page', snapshot });
    candidate.close();
  } finally { link.dispose(); }
});

test('a trusted automatic connection checks the saved target without another browser prompt', async () => {
  const n = network();
  const first = await listen(() => {}, () => {}, ['project'], n.options);
  try { await certify(first, n); } finally { first.dispose(); }
  const ready = vi.fn(), comparison = vi.fn(async () => true);
  const options = { ...n.options, manual: false };
  const another = await listen(ready, () => {}, ['project'], options);
  try {
    expect(await probe(another.port, memoryTrust())).toBeUndefined();
    const wrong = memoryTrust();
    wrong.map.set(n.browser.map.keys().next().value!, credential());
    expect(await probe(another.port, wrong)).toBeUndefined();
    const candidate = await certify(another, n, comparison);
    expect(ready).toHaveBeenCalledOnce();
    expect(candidate.offer.targets).toStrictEqual([{ site: SITE, projectId: ownProject }]);
    expect(candidate.offer.trusted).toBe(true);
    expect(candidate.offer.manual).toBe(false);
    expect(comparison).not.toHaveBeenCalled();
    expect(n.options.confirm).toHaveBeenLastCalledWith(n.choice, '');
    candidate.close();
  } finally { another.dispose(); }
});

test('active workspace keeps its discovery port while a second workspace can connect', async () => {
  const n = network();
  const first = await listen(() => {}, () => {}, ['project'], n.options);
  try {
    const candidate = await certify(first, n);
    expect(await probe(first.port, n.browser)).toBeUndefined();
    expect(await hasBrowserTrust(n.vscode, 'other-dir')).toBe(false);
    const options = { ...n.options, trustKey: 'other-dir' };
    const second = await listen(() => {}, () => {}, ['project'], options);
    try {
      expect(second.port).not.toBe(first.port);
      const next = await certify(second, { ...n, options });
      expect(next.connected).toBe(true);
      expect(candidate.connected).toBe(true);
      expect(await hasBrowserTrust(n.vscode, 'other-dir')).toBe(true);
    } finally { second.dispose(); }
  } finally { first.dispose(); }
});

test.each([
  ['different site', { site: CLOUD, projectId: ownProject, scope: 'project' }],
  ['different project', { site: SITE, projectId: 'b'.repeat(24), scope: 'project' }],
  ['single scope', { site: SITE, projectId: ownProject, scope: 'single' }],
] as const)('rejects a mismatched %s without prompting or authorizing', async (_name, choice) => {
  const n = network(), ready = vi.fn(), closed = vi.fn();
  const link = await listen(ready, closed, ['project'], n.options);
  try {
    const candidate = await probe(link.port, n.browser);
    expect(candidate).toBeDefined();
    const confirm = vi.fn(async () => true);
    await expect(candidate!.connect(choice, confirm, async () => ({ kind: 'ok' }), () => {})).rejects.toThrow();
    expect(n.options.confirm).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(n.vscode.map.size).toBe(0);
  } finally { link.dispose(); }
});

test.each(['Chrome', 'VS Code'] as const)('waits for both approvals and respects a cancellation in %s', async (side) => {
  const n = network(), ready = vi.fn();
  if (side === 'VS Code') n.options.confirm.mockResolvedValue(false);
  const link = await listen(ready, () => {}, ['project'], n.options);
  try {
    const candidate = await probe(link.port, n.browser);
    expect(candidate?.offer.targets).toEqual([]);
    await expect(candidate!.connect(n.choice, async () => side !== 'Chrome',
      async () => ({ kind: 'ok' }), () => {})).rejects.toThrow();
    expect(ready).not.toHaveBeenCalled();
    expect(n.vscode.map.size).toBe(0);
    expect(n.browser.map.size).toBe(0);
  } finally { link.dispose(); }
});

test('expires a waiting session without persisting trust', async () => {
  const n = network(), closed = vi.fn(), ready = vi.fn();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const link = await listen(ready, closed, ['project'], n.options);
  try {
    const trial = await probe(link.port, n.browser);
    expect(trial).toBeDefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(closed).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    expect(n.vscode.map.size).toBe(0);
  } finally { link.dispose(); }
});

test.each(['Chrome', 'VS Code'] as const)('reports a manual disconnect from %s to both sides', async (side) => {
  const n = network(), closed = vi.fn(), browserClosed = vi.fn();
  const link = await listen(() => {}, closed, ['project'], n.options);
  let candidate: Candidate | undefined;
  try {
    candidate = await probe(link.port, n.browser);
    await candidate!.connect(n.choice, async () => true, async () => ({ kind: 'ok' }), browserClosed);
    if (side === 'Chrome') candidate!.disconnect(); else link.disconnect();
    await vi.waitFor(() => {
      expect(closed).toHaveBeenCalledWith(false, true);
      expect(browserClosed).toHaveBeenCalledWith(true);
    });
  } finally { candidate?.close(); link.dispose(); }
});

test('sends an explicitly resumed session only from a trusted paused offer', async () => {
  const n = network();
  const first = await listen(() => {}, () => {}, ['project'], n.options);
  try { await certify(first, n); } finally { first.dispose(); }
  const ready = vi.fn();
  const paused = await listen(ready, () => {}, ['project'], { ...n.options, manual: false, paused: true });
  try {
    const candidate = await probe(paused.port, n.browser);
    expect(candidate?.offer.paused).toBe(true);
    await expect(candidate!.connect(n.choice, async () => true, async () => ({ kind: 'ok' }),
      () => {})).rejects.toThrow();
    const resume = { ...n.choice, resume: true } as const;
    await certify(paused, { ...n, choice: resume });
    expect(ready).toHaveBeenCalledOnce();
    expect(n.options.confirm).toHaveBeenLastCalledWith(resume, '');
  } finally { paused.dispose(); }
});


test('a verified baseline at one site never establishes a baseline at the other site', async () => {
  const { home, root, file, page } = await setup();
  page.text = 'initial\n';
  await writeFile(file, page.text);
  const link = (site: string) => ({
    site,
    connected: true,
    async request(req: Request): Promise<Outcome> {
      return req.kind === 'read' ? { kind: 'page', snapshot: { ...page } } : { kind: 'uncertain' };
    },
  });
  const platform = new BrowserSync(home, root, 'a.tex', link(SITE), () => undefined);
  const cloud = new BrowserSync(home, root, 'a.tex', link(CLOUD), () => undefined);
  expect((await platform.check()).equal).toBe(true);
  page.text = 'remote changed\n';
  await writeFile(file, 'local changed\n');
  const sitePlan = (await platform.scan(page, '')).plan;
  const cloudPlan = (await cloud.scan(page, '')).plan;
  expect(sitePlan.base).toBeDefined();
  expect(sitePlan.status).toContain('冲突');
  expect(cloudPlan.base).toBeUndefined();
  expect(cloudPlan.status).toContain('首次不同');
});

test('site-scoped mappings and shared pending lock prevent another site from clearing a receipt', async () => {
  const { home, root, page } = await setup();
  const id = page.projectId;
  const mapping = { local: 'a.tex', path: page.path, documentId: page.documentId };
  const platformConfig = new ConfigStore(home, root, id, SITE);
  const cloudConfig = new ConfigStore(home, root, id, CLOUD);
  await platformConfig.save(undefined, [mapping], [], 'preview');
  expect(await cloudConfig.load()).toBeUndefined();
  await cloudConfig.save(undefined, [], [], 'receive');
  expect((await platformConfig.load())?.pairs).toEqual([mapping]);
  expect((await cloudConfig.load())?.site).toBe(CLOUD);
  const makeLink = (site: string) => ({
    site,
    connected: true,
    async request(req: Request): Promise<Outcome> {
      return req.kind === 'read' ? { kind: 'page', snapshot: { ...page } } : { kind: 'uncertain' };
    },
  });
  const cloudLink = makeLink(CLOUD), platformLink = makeLink(SITE);
  const cloud = new BrowserSync(home, root, 'a.tex', cloudLink, () => undefined, verifiedBinding);
  const platform = new BrowserSync(home, root, 'a.tex', platformLink, () => undefined, verifiedBinding);
  const preview = await cloud.check();
  await expect(cloud.apply(preview, 'push', () => {})).rejects.toThrow(/待核验/);
  expect(await cloud.backups()).toHaveLength(1);
  expect(await platform.backups()).toHaveLength(0);
  const blocked = await platform.check();
  expect(blocked.blocked).toContain(CLOUD);
  expect(blocked.canArchive).toBe(false);
  await expect(platform.archive(blocked)).rejects.toThrow();
  await expect(platform.archive({ ...blocked, canArchive: true })).rejects.toThrow();
  expect(cloud.pending).toBe(platform.pending);
  await expect(new Store(home, id).withWorkspace(root, async () => {})).rejects.toThrow(/浏览器同步待核验/);
  cloudLink.site = SITE;
  await expect(cloud.check()).rejects.toThrow();
});

test('binding migration waits for confirmation and survives project lock and save errors', async () => {
  const { home, root, page } = await setup();
  const oldRoot = join(root, 'old');
  await mkdir(oldRoot);
  const mapping = { local: 'a.tex', path: page.path, documentId: page.documentId };
  const oldStore = new ConfigStore(home, oldRoot, page.projectId, SITE);
  const previous = await oldStore.save(undefined, [mapping], [], 'receive');
  const oldGuard = new BindingGuard(home, oldRoot, () => true, true);
  expect(await oldGuard.prepare(SITE, page.projectId)).toEqual([]);
  await oldGuard.activate(SITE, page.projectId);
  const singleGuard = new BindingGuard(home, root, () => true, false);
  prompts.messages = [];
  await expect(singleGuard.prepare(SITE, page.projectId, 'single')).rejects.toThrow(/单文件连接不会解除/);
  expect(prompts.messages).toEqual([]);
  expect(await oldStore.load()).toEqual(previous);
  let connected = true;
  const guard = new BindingGuard(home, root, () => connected, true);
  prompts.answer = undefined;
  expect(await guard.prepare(SITE, page.projectId)).toBeUndefined();
  expect(await oldStore.load()).toEqual(previous);
  prompts.answer = '解除旧绑定并继续';
  const conflicts = await guard.prepare(SITE, page.projectId);
  expect(conflicts).toHaveLength(1);
  const next = new ConfigStore(home, root, page.projectId, SITE);
  const projectLock = join(home, 'project-guard', sha(JSON.stringify([SITE, page.projectId])));
  await withLock(projectLock, async () => {
    await expect(guard.finalize(SITE, page.projectId, conflicts!, () =>
      next.save(undefined, [mapping], [], 'preview'), (saved) => next.restore(saved, undefined))).rejects.toThrow();
  });
  expect(await oldStore.load()).toEqual(previous);
  expect(await next.load()).toBeUndefined();
  const oldLock = join(browserDir(home, oldRoot), 'project-' + sha(JSON.stringify([SITE, page.projectId])));
  await withLock(oldLock, async () => {
    await expect(guard.finalize(SITE, page.projectId, conflicts!, () =>
      next.save(undefined, [mapping], [], 'preview'), (saved) => next.restore(saved, undefined))).rejects.toThrow();
  });
  expect(await oldStore.load()).toEqual(previous);
  expect(await next.load()).toBeUndefined();
  await expect(guard.finalize(SITE, page.projectId, conflicts!, async () => { throw Error('save failed'); }))
    .rejects.toThrow('save failed');
  expect(await oldStore.load()).toEqual(previous);
  expect(await next.load()).toBeUndefined();
  await expect(guard.finalize(SITE, page.projectId, conflicts!, async () => {
    const created = await next.save(undefined, [mapping], [], 'preview');
    connected = false;
    return created;
  }, (created) => next.restore(created, undefined))).rejects.toThrow();
  connected = true;
  expect(await oldStore.load()).toEqual(previous);
  expect(await next.load()).toBeUndefined();
  const saved = await guard.finalize(SITE, page.projectId, conflicts!, () =>
    next.save(undefined, [mapping], [], 'preview'), (created) => next.restore(created, undefined));
  expect(saved?.pairs).toEqual([mapping]);
  expect(await oldStore.load()).toBeUndefined();
  expect((await listBindings(home)).filter((r) => r.kind === 'browser')).toHaveLength(1);
  await guard.verify(SITE, page.projectId, mapping.local, mapping);
  await expect(oldGuard.verify(SITE, page.projectId, mapping.local, mapping)).rejects.toThrow();
});

test('single-file sessions allow an independent local pair and prevent cross-site ID collisions', async () => {
  const { home, root, page } = await setup();
  const other = join(root, 'other');
  await mkdir(other);
  const mapping = { local: 'other-local.tex', path: page.path, documentId: page.documentId };
  await new ConfigStore(home, root, page.projectId, SITE).save(undefined, [mapping], [], 'preview');
  await new ConfigStore(home, other, page.projectId, CLOUD).save(undefined, [mapping], [], 'preview');
  const guard = new BindingGuard(home, root, () => true);
  const conflicts = await guard.prepare(SITE, page.projectId);
  expect(conflicts).toEqual([]);
  await guard.activate(SITE, page.projectId);
  await guard.verify(SITE, page.projectId, 'a.tex', page);
  const all = await listBindings(home);
  expect(bindingConflicts(all, root, SITE, page.projectId)).toHaveLength(0);
  expect(bindingConflicts(all, root, CLOUD, page.projectId)).toHaveLength(1);
});

test('expected manager target rejects wrong project, site, changed record and pending', async () => {
  const { home, root, page } = await setup();
  const other = join(root, 'old');
  await mkdir(other);
  const store = new ConfigStore(home, other, page.projectId, SITE);
  const mapping = { local: 'a.tex', path: page.path, documentId: page.documentId };
  const c = await store.save(undefined, [mapping], [], 'preview');
  const expected = (await listBindings(home))[0]!;
  const guard = new BindingGuard(home, root, () => true, true, expected);
  expect(() => guard.assertExpectedSite(CLOUD)).toThrow(/站点/);
  await expect(guard.assertExpected(SITE, 'b'.repeat(24))).rejects.toThrow(/项目/);
  await guard.assertExpected(SITE, page.projectId);
  await store.save(c, [], [], 'preview');
  await expect(guard.assertExpected(SITE, page.projectId)).rejects.toThrow(/变化/);
});

test('existing pending work can reconnect and be archived without a new binding', async () => {
  const { home, root, page, link, editor, sync } = await setup();
  await expect(sync.apply(await sync.check(), 'push', () => {})).rejects.toThrow(/待核验/);
  const guard = new BindingGuard(home, root, () => true);
  expect(await guard.prepare(SITE, page.projectId)).toEqual([]);
  await guard.activate(SITE, page.projectId);
  const reconnected = new BrowserSync(home, root, 'a.tex', link, () => editor, guard);
  const pending = await reconnected.check();
  expect(pending.canArchive).toBe(true);
  await reconnected.archive(pending);
  expect((await reconnected.check()).hold).toBeUndefined();
});

test('pending old binding cannot be released', async () => {
  const { home, root, page } = await setup();
  const other = join(root, 'old');
  await mkdir(other);
  const store = new ConfigStore(home, other, page.projectId, SITE);
  const mapping = { local: 'a.tex', path: page.path, documentId: page.documentId };
  const old = await store.save(undefined, [mapping], [], 'preview');
  await writeFile(join(browserDir(home, other), 'pending.json'), '{}');
  const guard = new BindingGuard(home, root, () => true, true);
  await expect(guard.prepare(SITE, page.projectId)).rejects.toThrow(/待核验/);
  expect(await store.load()).toEqual(old);
});

test('a paused Git record does not block recovering this workspace browser pending receipt', async () => {
  const { home, root, page, link, editor, sync } = await setup();
  const mapping = { local: 'a.tex', path: page.path, documentId: page.documentId };
  await new ConfigStore(home, root, page.projectId, SITE).save(undefined, [mapping], [], 'preview');
  const git = binding(page.projectId, root);
  git.paused = true;
  const gitStore = new Store(home, page.projectId);
  await mkdir(gitStore.dir, { recursive: true });
  await gitStore.save(git);
  await expect(sync.apply(await sync.check(), 'push', () => {})).rejects.toThrow(/待核验/);
  const guard = new BindingGuard(home, root, () => true);
  expect(await guard.prepare(SITE, page.projectId)).toEqual([]);
  await guard.activate(SITE, page.projectId);
  const recovered = new BrowserSync(home, root, 'a.tex', link, () => editor, guard);
  const pending = await recovered.check();
  expect(pending.canArchive).toBe(true);
  await recovered.archive(pending);
});

test('local discovery answers only the exact Chrome HEAD and returns no project data', async () => {
  const n = network();
  const ready = vi.fn();
  const link = await listen(ready, () => {}, ['project'], n.options);
  const allowedOrigin = 'chrome-extension://' + EXTENSION_ID;
  const host = '127.0.0.1:' + link.port;
  const inspect = (method = 'HEAD', url = HEALTH_PATH, origin: string | undefined = allowedOrigin, authority = host) =>
    new Promise<{ status?: number; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: link.port, method, path: url,
        headers: { Host: authority, ...(origin ? { Origin: origin } : {}) },
      }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        res.on('error', reject);
      });
      req.once('error', reject);
      req.end();
    });
  try {
    const good = await inspect();
    expect(good.status).toBe(204);
    expect(good.headers[HEALTH_VERSION_HEADER.toLowerCase()]).toBe(String(VERSION));
    expect(good.headers['cache-control']).toBe('no-store');
    expect(good.headers['access-control-allow-origin']).toBe(allowedOrigin);
    expect(good.headers['access-control-expose-headers']).toBe(HEALTH_VERSION_HEADER);
    expect(good.headers['access-control-allow-credentials']).toBeUndefined();
    expect(good.body).toBe('');
    const rejected = await Promise.all([
      inspect('GET'), inspect('HEAD', HEALTH_PATH + '?project=abc'),
      inspect('HEAD', HEALTH_PATH, SITE), inspect('HEAD', HEALTH_PATH, ''),
      inspect('HEAD', HEALTH_PATH, allowedOrigin, 'localhost:' + link.port),
    ]);
    for (const result of rejected) {
      expect(result.status).toBe(404);
      expect(result.headers[HEALTH_VERSION_HEADER.toLowerCase()]).toBeUndefined();
      expect(result.headers['access-control-allow-origin']).toBeUndefined();
      expect(result.body).toBe('');
    }
    expect(ready).not.toHaveBeenCalled();
    expect(link.connected).toBe(false);
  } finally {
    link.dispose();
  }
});

test('discovery identifies a listener across probes without reusing its identity after reopening', async () => {
  const n = network();
  const first = await listen(() => {}, () => {}, ['project'], n.options);
  let firstId: string | undefined;
  try {
    const a = await probe(first.port, n.browser);
    const b = await probe(first.port, n.browser);
    expect(a?.offer.windowId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a?.offer.windowId).toBe(b?.offer.windowId);
    firstId = a?.offer.windowId;
    a?.close();
    b?.close();
  } finally {
    first.dispose();
  }
  const next = await listen(() => {}, () => {}, ['project'], n.options);
  try {
    const c = await probe(next.port, n.browser);
    expect(c?.offer.windowId).toMatch(/^[0-9a-f-]{36}$/);
    expect(c?.offer.windowId).not.toBe(firstId);
    c?.close();
  } finally {
    next.dispose();
  }
});

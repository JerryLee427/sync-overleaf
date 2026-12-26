import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { CLOUD, SITE } from '../../src/browser/protocol';
import { BackupManager } from '../src/backup-data';
import { binding, browserDir, pair, serialize, Store } from '../src/store';
import { sha } from '../src/local';

const scratch: string[] = [];
afterEach(async () => { for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true }); });
const project = '1'.repeat(24), doc = '2'.repeat(24);
async function setup() {
  const temp = await mkdtemp(join(tmpdir(), 'overleaf-backup-')); scratch.push(temp);
  const home = join(temp, 'storage'), root = join(temp, 'paper');
  await mkdir(root); await mkdir(home);
  const store = new Store(home, project), b = binding(project, root);
  b.pairs = [pair('a.tex', 'a.tex')];
  await mkdir(store.dir, { recursive: true }); await store.save(b);
  return { temp, home, root, store, b, mgr: new BackupManager(home) };
}
function gitJob(root?: string, offset = 0, steps?: object[]) {
  return { id: randomUUID(), time: Date.now() - offset, head: 'a'.repeat(40), mode: 'auto', manual: true,
    ...(root ? { root } : {}), steps: steps ?? [{ id: randomUUID(), local: 'a.tex', cloud: 'a.tex', beforeLocal: 'local', beforeRemote: 'remote', target: 'result' }] };
}
async function gitBackup(store: Store, job: ReturnType<typeof gitJob>) {
  await store.archive(job as never);
  return ['git', project, `${job.time}-${job.id}.json`].join('/');
}
async function browserBackup(home: string, root: string, site = SITE, offset = 0) {
  const job = { id: randomUUID(), time: Date.now() - offset, root, site, local: 'a.bib', raw: 'local bib',
    page: { projectId: project, documentId: doc, path: 'r.bib', text: 'web bib' }, direction: 'merge', target: 'merged bib' };
  const workspace = browserDir(home, root), dir = site === SITE ? workspace : join(workspace, 'site-' + sha(site));
  await mkdir(dir, { recursive: true });
  const name = `${job.time}-${job.id}.json`; await writeFile(join(dir, name), serialize(job));
  const key = ['browser', workspace.split('/').at(-1), ...(site === SITE ? [] : ['site-' + sha(site)]), name].join('/');
  return { key, job, workspace };
}
test('finds legacy Git and both browser locations with stable document identities and original text', async () => {
  const { home, root, store, mgr } = await setup();
  const key = await gitBackup(store, gitJob());
  const local = await browserBackup(home, root), cloud = await browserBackup(home, root, CLOUD);
  const list = await mgr.list(); expect(list).toHaveLength(3);
  expect(await mgr.get(key)).toMatchObject({kind:'git', project, root, site:CLOUD, files:[{local:'a.tex',remote:'a.tex',beforeLocal:'local',beforeRemote:'remote',target:'result'}]});
  expect(await mgr.get(cloud.key)).toMatchObject({kind:'browser',root,site:CLOUD,project,files:[{documentId:doc, local:'a.bib', remote:'r.bib',beforeLocal:'local bib',beforeRemote:'web bib',target:'merged bib'}]});
  expect(await mgr.getBrowserBackup(local.key)).toEqual(local.job);
});
test('pins, pending records and corrupted data remain protected, and approval is invalidated by changes', async () => {
  const { home, root, store, b, mgr } = await setup();
  const one = gitJob(root), two = gitJob(root, 1000), key1 = await gitBackup(store, one), key2 = await gitBackup(store, two);
  await mgr.setPinned(key1, true); expect((await mgr.plan([key1])).blocked[0]?.reason).toMatch('保留');
  const initial = await mgr.plan([key2]);
  b.pending = two as never; b.pairs = [ { ...b.pairs[0]!, id: (two.steps[0] as {id:string}).id } ]; await store.save(b);
  await expect(mgr.remove(initial)).rejects.toThrow();
  expect((await mgr.plan([key2])).blocked[0]?.reason).toMatch('待核验');
  const browser = await browserBackup(home, root);
  await writeFile(join(browser.workspace, 'pending.json'), serialize(browser.job));
  expect((await mgr.plan([browser.key])).blocked[0]?.reason).toMatch('待核验');
  await writeFile(join(browser.workspace, 'pending.json'), 'broken');
  expect((await mgr.plan([browser.key])).blocked[0]?.reason).toMatch('损坏');
  const path = join(store.dir, 'history', key1.split('/').at(-1)!); await writeFile(path, 'broken');
  const damaged = (await mgr.list()).find(x => x.key === key1)!;
  expect(damaged.protectedReason).toMatch('损坏');
  await expect(readFile(path, 'utf8')).resolves.toBe('broken');
});
test('legacy backup with more than one possible root cannot be silently deleted', async () => {
  const { store, root, temp, b, mgr } = await setup();
  const key = await gitBackup(store, gitJob());
  const archived = join(store.dir, 'released-bindings'); await mkdir(archived);
  await writeFile(join(archived, `${Date.now()}-${randomUUID()}.json`), serialize({ ...b, root: join(temp,'other') }));
  expect((await mgr.get(key)).root).toBe('');
  expect((await mgr.plan([key])).blocked[0]?.reason).toMatch('来源不确定');
});
test('manual deletion checks revision again and only removes selected backup', async () => {
  const { store, root, mgr } = await setup();
  const a = await gitBackup(store, gitJob(root)), b = await gitBackup(store, gitJob(root, 1000));
  const plan = await mgr.plan([a]); expect(plan.count).toBe(1); expect(plan.bytes).toBeGreaterThan(0);
  expect(await mgr.remove(plan)).toEqual({count:1, bytes:plan.bytes});
  expect((await mgr.list()).map(x => x.key)).toEqual([b]);
  await expect(mgr.remove(plan)).rejects.toThrow();
});
test('automatic cleanup is disabled by default and retains recent count, age and every file of multi-file batches', async () => {
  const { store, root, mgr } = await setup();
  const day = 24 * 60 * 60 * 1000;
  const newer = await gitBackup(store, gitJob(root, day));
  const old = await gitBackup(store, gitJob(root, 120 * day));
  const twoFiles = await gitBackup(store, gitJob(root, 130 * day, [
    {id:randomUUID(),local:'a.tex',cloud:'a.tex',beforeLocal:'a',beforeRemote:'b',target:'c'},
    {id:randomUUID(),local:'special.bib',cloud:'special.bib',beforeLocal:'a',beforeRemote:'b',target:'c'},
  ]));
  expect(await mgr.getSettings()).toEqual({enabled:false,days:90,keep:30});
  expect((await mgr.cleanupAuto()).count).toBe(0);
  await mgr.setSettings({enabled:true,days:90,keep:1});
  expect((await mgr.cleanupAuto()).count).toBe(1);
  expect((await mgr.list()).map(x => x.key)).toEqual([newer,twoFiles]);
  await expect(mgr.get(old)).rejects.toThrow();
});
test('batch rechecks all projects before deleting any item when one operation becomes pending', async () => {
  const { home, root, store, mgr } = await setup();
  const git = await gitBackup(store, gitJob(root)), browser = await browserBackup(home, root);
  const plan = await mgr.plan([git, browser.key]);
  expect(plan.count).toBe(2);
  await writeFile(join(browser.workspace, 'pending.json'), serialize(browser.job));
  await expect(mgr.remove(plan)).rejects.toThrow();
  expect((await mgr.list()).map(x => x.key).sort()).toEqual([git, browser.key].sort());
});
test('records with explicit root remain identifiable after Git project was rebound', async () => {
  const { store, root, temp, b, mgr } = await setup();
  const key = await gitBackup(store, gitJob(root));
  b.root = join(temp, 'other'); await store.save(b);
  expect((await mgr.get(key)).root).toBe(root);
  expect((await mgr.plan([key])).count).toBe(1);
});

test('archived uncertain operations are labeled, excluded from automatic cleanup and manually deletable', async () => {
  const { home, root, store, b, mgr } = await setup();
  const day = 24 * 60 * 60 * 1000;
  const git = gitJob(root, 120 * day, [{
    id: b.pairs[0]!.id, local: 'a.tex', cloud: 'a.tex',
    beforeLocal: 'local', beforeRemote: 'remote', target: 'result',
  }]);
  const gitKey = await gitBackup(store, git);
  const browser = await browserBackup(home, root, CLOUD, 120 * day);
  const gitArchive = join(store.dir, 'released-bindings'), browserArchive = join(browser.workspace, 'released-bindings');
  await mkdir(gitArchive, { recursive: true }); await mkdir(browserArchive, { recursive: true });
  await writeFile(join(gitArchive, `${Date.now()}-${randomUUID()}.json`), serialize({ ...b, pending: git }));
  await writeFile(join(browserArchive, `${Date.now()}-${randomUUID()}.json`), serialize(browser.job));
  await gitBackup(store, gitJob(root, day));
  await browserBackup(home, root, CLOUD, day);

  const entries = await mgr.list();
  for (const key of [gitKey, browser.key]) {
    const entry = entries.find((item) => item.key === key)!;
    expect(entry.archivedUnknown).toBe(true);
    expect(entry.operation).toContain('已归档，结果未知');
    expect(entry.protectedReason).toBeUndefined();
  }
  await mgr.setSettings({ enabled: true, days: 90, keep: 1 });
  expect((await mgr.cleanupAuto()).count).toBe(0);
  const plan = await mgr.plan([gitKey, browser.key]);
  expect(plan.count).toBe(2);
  expect(plan.items.every((item) => item.archivedUnknown)).toBe(true);
  expect((await mgr.remove(plan)).count).toBe(2);
});

test('a previously confirmed deletion cannot remove an operation archived after the preview', async () => {
  const { home, root, store, b, mgr } = await setup();
  const git = gitJob(root, 0, [{ id: b.pairs[0]!.id, local: 'a.tex', cloud: 'a.tex',
    beforeLocal: 'local', beforeRemote: 'remote', target: 'result' }]);
  const gitKey = await gitBackup(store, git);
  const browser = await browserBackup(home, root);
  const plan = await mgr.plan([gitKey, browser.key]);
  expect(plan.count).toBe(2);
  const dir = join(browser.workspace, 'released-bindings');
  await mkdir(dir);
  await writeFile(join(dir, `${Date.now()}-${randomUUID()}.json`), serialize(browser.job));
  await expect(mgr.remove(plan)).rejects.toThrow();
  expect((await mgr.list()).map((item) => item.key).sort()).toEqual([gitKey, browser.key].sort());
});

test('large history returns only metadata until a specific backup is opened', async () => {
  const { store, root, mgr } = await setup();
  const marker = 'PRIVATE_DOCUMENT_CONTENT_' + 'x'.repeat(128 * 1024);
  const keys: string[] = [];
  for (let i = 0; i < 16; i++) keys.push(await gitBackup(store, gitJob(root, i + 1000, [
    {id:randomUUID(),local:'a.tex',cloud:'a.tex',beforeLocal:marker,beforeRemote:marker,target:marker},
  ])));
  const rows = await mgr.list(); expect(rows).toHaveLength(16);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE_DOCUMENT_CONTENT_');
  expect(rows[0]!.files[0]).not.toHaveProperty('beforeLocal');
  expect((await mgr.get(keys[0]!)).files[0]!.beforeLocal).toBe(marker);
  expect((await mgr.plan(keys)).count).toBe(16);
});
test('semantically malformed pending records protect all records in their project or workspace', async () => {
  const { home, root, store, b, mgr } = await setup();
  const git1 = await gitBackup(store, gitJob(root)), git2 = await gitBackup(store, gitJob(root, 500));
  await writeFile(join(store.dir, 'binding.json'), serialize({...b, pending:{id:randomUUID(),time:Date.now(),steps:[]}}));
  const one = await browserBackup(home, root), two = await browserBackup(home, root, CLOUD);
  await writeFile(join(one.workspace, 'pending.json'), serialize({...one.job, root: '/wrong/root'}));
  const result = await mgr.plan([git1, git2, one.key, two.key]);
  expect(result.count).toBe(0);
  expect(result.blocked).toHaveLength(4);
  expect(result.blocked.every(x => x.reason.includes('损坏'))).toBe(true);
});

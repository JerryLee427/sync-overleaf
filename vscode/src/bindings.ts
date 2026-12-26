import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { link, lstat, mkdir, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { CLOUD, clean, objectId, safeTex, uuid, validFile } from '../../src/browser/protocol';
import { projectLabel } from '../../src/browser/site-label';
import type { Config } from './browser/mappings';
import { atomic, decode, missing, sha, tex, uniquePaths } from './local';
import { browserDir, read, serialize, Store, withLock, type Binding, type Journal, type Mode } from './store';
import type { Backup } from './browser/sync';

export type BindingInfo = {
  kind: 'git' | 'browser';
  site: string;
  projectId: string;
  root: string;
  mode: Mode;
  paused: boolean;
  pending: boolean;
  pairs: {
    local: string;
    path: string;
    documentId?: string;
    shelved?: boolean;
  }[];
  excluded: string[];
  revision: string;
  branch?: string;
  /** Snapshot of the uncertain operation shown to the user before reset. */
  pendingRevision?: string;
  pendingSummary?: { time: number; direction: string; files: string[] };
  /** A single-file session can have a pending record without project configuration. */
  synthetic?: true;
};

const invalid = () => Error('绑定记录已变化或无效，请重新检查。');
const releaseScope = new AsyncLocalStorage<{ active: boolean; dirs: Set<string> }>();
const validOrigin = (site: unknown): site is string => {
  if (typeof site !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(site)) return false;
  try {
    const u = new URL(site),
      labels = u.hostname.split('.');
    return (
      u.origin === site &&
      labels.length >= 2 &&
      u.hostname.length <= 253 &&
      labels.every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) &&
      /[a-z]/.test(labels.at(-1)!)
    );
  } catch {
    return false;
  }
};
/** Shared lock directory for all write paths affecting one site and project. */
export function projectGuardDir(home: string, site: string, projectId: string) {
  if (!validOrigin(site) || !objectId(projectId)) throw invalid();
  return join(home, 'project-guard', sha(JSON.stringify([site, projectId])));
}
const rootKey = (root: string) => {
  if (typeof root !== 'string' || !isAbsolute(root) || normalize(root) !== root || root.includes('\0'))
    throw invalid();
  return root.normalize('NFC').toLowerCase();
};
/**
 * Detect an actual paired file shared by two different projects whose roots
 * are nested. Equal-root behavior remains governed by the existing workflows.
 */
export function assertNoNestedPairConflicts(
  records: BindingInfo[],
  root: string,
  pairs: readonly { local: string; shelved?: boolean }[],
  own: { kind: BindingInfo['kind']; site: string; projectId: string },
) {
  const current = rootKey(root);
  const contains = (parent: string, child: string) => {
    const part = relative(parent, child);
    return !!part && !isAbsolute(part) && part !== '..' && !part.startsWith('../') && !part.startsWith('..\\');
  };
  const paths = new Set(pairs.filter((p) => !p.shelved).map((p) => rootKey(join(root, tex(p.local)))));
  if (!paths.size) return;
  for (const record of records) {
    if (record.kind === own.kind && record.site === own.site && record.projectId === own.projectId) continue;
    if (record.kind === 'git' && record.paused && !record.pending) continue;
    const other = rootKey(record.root);
    if (!contains(current, other) && !contains(other, current)) continue;
    const conflict = record.pairs.find((p) => !p.shelved && paths.has(rootKey(join(record.root, tex(p.local)))));
    if (conflict) throw Error(
      '此文件已与另一个项目配对，请先在「管理绑定」中检查 ' +
      join(record.root, conflict.local) + '。现有正文和备份不会更改。',
    );
  }
}
async function directories(path: string) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}
async function rawRevision(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw invalid();
    return sha(await readFile(path));
  } catch (error) {
    if (missing(error)) return '';
    throw error;
  }
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}
function browserPendingPath(home: string, root: string) {
  return join(browserDir(home, root), 'pending.json');
}
async function browserPendingFile(home: string, file: string): Promise<{ job: Backup; revision: string } | undefined> {
  let raw: Buffer;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw invalid();
    raw = await readFile(file);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  const record = JSON.parse(raw.toString()) as { version: number; data: string; hash: string };
  if (record.version !== 1 || typeof record.data !== 'string' || sha(record.data) !== record.hash) throw invalid();
  const job = JSON.parse(record.data) as Backup;
  rootKey(job?.root);
  if (!job || browserDir(home, job.root) !== dirname(file) || !validOrigin(job.site) || !objectId(job.page?.projectId) ||
      !objectId(job.page?.documentId) || !safeTex(job.local) || !safeTex(job.page.path) ||
      !uuid(job.id) || !Number.isFinite(job.time) || !['push', 'pull', 'merge'].includes(job.direction) ||
      typeof job.target !== 'string' || typeof job.raw !== 'string' || typeof job.page.text !== 'string') throw invalid();
  return { job, revision: sha(raw) };
}
async function browserPending(home: string, root: string) {
  const pending = await browserPendingFile(home, browserPendingPath(home, root));
  if (pending && pending.job.root !== root) throw invalid();
  return pending;
}
const pendingSummary = (job: Backup) => ({
  time: job.time,
  direction: job.direction === 'push' ? '本地 → 网页' : job.direction === 'pull' ? '网页 → 本地' : '合并两端',
  files: [job.local],
});
function gitPendingSummary(job: Journal) {
  const mode = job.manual ? '手动同步' : '项目同步';
  let direction = mode;
  try {
    let remote = 0, local = 0;
    for (const step of job.steps) {
      if (typeof step.beforeLocal !== 'string' || typeof step.beforeRemote !== 'string' ||
          typeof step.target !== 'string') throw invalid();
      if (decode(Buffer.from(step.beforeRemote)).text !== step.target) remote++;
      if (decode(Buffer.from(step.beforeLocal)).text !== step.target) local++;
    }
    direction += ' · 预计更新网页 ' + remote + ' 份、本地 ' + local + ' 份';
  } catch {
    // Older or invalid data can still be archived without making up an estimate.
  }
  return { time: job.time, direction, files: job.steps.map((step) => step.local) };
}
async function archiveFile(file: string, dir: string) {
  const archive = join(dir, 'released-bindings');
  await mkdir(archive, { recursive: true, mode: 0o700 });
  const info = await lstat(archive);
  if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
  const archived = join(archive, Date.now() + '-' + randomUUID() + '.json');
  await rename(file, archived);
  return archived;
}
async function gitRecords(home: string, problems?: string[]) {
  const records: { id: string; binding: Binding; revision: string }[] = [];
  for (const id of await directories(home)) {
    if (!/^[a-f0-9]{24}$/.test(id)) continue;
    try {
      const file = join(home, id, 'binding.json');
      const revision = await rawRevision(file);
      if (!revision) continue;
      const binding = await new Store(home, id).config();
      if (!binding || revision !== (await rawRevision(file))) throw invalid();
      rootKey(binding.root);
      if (binding.branch !== undefined && typeof binding.branch !== 'string') throw invalid();
      records.push({ id, binding, revision });
    } catch (error) {
      if (!problems) throw error;
      problems.push('一条 Git 项目绑定记录损坏或不可读取。');
    }
  }
  return records;
}
async function browserRecord(home: string, workspace: string, project: string) {
  const file = join(home, 'browser', workspace, project, 'files.json');
  const revision = await rawRevision(file);
  if (!revision) return undefined;
  const candidate = await read<Config>(file);
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    !validOrigin(candidate.site) ||
    !objectId(candidate.projectId)
  )
    throw invalid();
  rootKey(candidate.root);
  if (
    browserDir(home, candidate.root) !== join(home, 'browser', workspace) ||
    project !== 'project-' + sha(JSON.stringify([candidate.site, candidate.projectId]))
  )
    throw invalid();
  if (
    !uuid(candidate.revision) ||
    !['preview', 'receive', 'auto'].includes(candidate.mode) ||
    !Array.isArray(candidate.excluded) ||
    !Array.isArray(candidate.pairs) ||
    candidate.excluded.some((p) => !safeTex(p)) ||
    candidate.pairs.some((p) => !p || !safeTex(p.local) || !validFile(p)) ||
    clean(candidate.pairs).length !== candidate.pairs.length
  )
    throw invalid();
  uniquePaths(candidate.pairs.map((p) => tex(p.local)));
  if (revision !== (await rawRevision(file))) throw invalid();
  return { config: candidate, revision };
}

/** List metadata only. No document text, backup or credential leaves storage. */
async function listResult(home: string, problems?: string[], workspaces?: string[],
  pendingRevisions = new Map<string, Promise<string>>()): Promise<BindingInfo[]> {
  const git = await gitRecords(home, problems);
  const browser: { config: Config; revision: string }[] = [];
  const base = join(home, 'browser');
  for (const workspace of await directories(base)) {
    if (!/^[a-f0-9]{64}$/.test(workspace)) continue;
    workspaces?.push(workspace);
    for (const project of await directories(join(base, workspace))) {
      if (!/^project-[a-f0-9]{64}$/.test(project)) continue;
      try {
        const record = await browserRecord(home, workspace, project);
        if (record) browser.push(record);
      } catch (error) {
        if (!problems) throw error;
        problems.push('一条浏览器项目绑定记录损坏或不可读取。');
      }
    }
  }
  const browserPendingRevision = (root: string) => {
    const key = rootKey(root);
    let value = pendingRevisions.get(key);
    if (!value) {
      value = problems
        ? exists(browserPendingPath(home, root)).then((present) => present ? 'present' : '')
        : rawRevision(browserPendingPath(home, root));
      pendingRevisions.set(key, value);
    }
    return value;
  };
  const pending = async (root: string) =>
    !!(await browserPendingRevision(root)) ||
    git.some((g) => rootKey(g.binding.root) === rootKey(root) && !!g.binding.pending);
  const result: BindingInfo[] = [];
  for (const { id, binding, revision } of git)
    result.push({
      kind: 'git',
      site: CLOUD,
      projectId: id,
      root: binding.root,
      mode: binding.mode,
      paused: binding.paused,
      pending: await pending(binding.root),
      pairs: binding.pairs.map((p) => ({
        local: p.local,
        path: p.cloud,
        ...(p.shelved ? { shelved: true } : {}),
      })),
      excluded: [],
      revision,
      ...(binding.pending ? {
        pendingRevision: revision,
        ...(problems ? { pendingSummary: gitPendingSummary(binding.pending) } : {}),
      } : {}),
      ...(binding.branch ? { branch: binding.branch } : {}),
    });
  for (const { config, revision } of browser) {
    // Hash at most once per directory, without decoding the operation's document text.
    const pendingRevision = await browserPendingRevision(config.root);
    result.push({
      kind: 'browser',
      site: config.site,
      projectId: config.projectId,
      root: config.root,
      mode: config.mode,
      paused: false,
      pending: await pending(config.root),
      pairs: config.pairs.map(({ local, path, documentId }) => ({
        local,
        path,
        documentId,
      })),
      excluded: [...config.excluded],
      revision,
      ...(!problems && pendingRevision ? { pendingRevision } : {}),
    });
  }
  return result.sort(
    (a, b) =>
      a.root.localeCompare(b.root) ||
      a.site.localeCompare(b.site) ||
      a.projectId.localeCompare(b.projectId) ||
      a.kind.localeCompare(b.kind),
  );
}

export async function listBindings(home: string): Promise<BindingInfo[]> {
  return listResult(home);
}

/** Read-only recovery view. Mutations must still use strict listBindings. */
export async function inspectBindings(
  home: string,
): Promise<{ bindings: BindingInfo[]; problems: string[] }> {
  const problems: string[] = [];
  const workspaces: string[] = [];
  const bindings = await listResult(home, problems, workspaces);
  const base = join(home, 'browser');
  for (const workspace of workspaces) {
    const file = join(base, workspace, 'pending.json');
    try {
      const pending = await browserPendingFile(home, file);
      if (!pending) continue;
      const { job } = pending;
      for (const binding of bindings)
        if (binding.kind === 'browser' && binding.root === job.root) {
          binding.pendingRevision = pending.revision;
          binding.pending = true;
        }
      const own = bindings.find((b) => b.kind === 'browser' && b.root === job.root &&
          b.site === job.site && b.projectId === job.page.projectId);
      if (own) {
        own.pendingSummary = pendingSummary(job);
        continue;
      }
      bindings.push({
        kind: 'browser', site: job.site, projectId: job.page.projectId, root: job.root,
        mode: 'preview', paused: false, pending: true, synthetic: true,
        revision: pending.revision, pendingRevision: pending.revision,
        pendingSummary: pendingSummary(job),
        pairs: [{ local: job.local, path: job.page.path, documentId: job.page.documentId }],
        excluded: [],
      });
    } catch {
      // Use checked identity only to help the user find a damaged record.
      // It must never authorize archival of an incomplete operation.
      let detail = '一条浏览器待核验记录损坏或不可读取。';
      try {
        const damaged = await read<Partial<Backup>>(file);
        if (typeof damaged.root === 'string' && validOrigin(damaged.site) &&
            objectId(damaged.page?.projectId)) {
          rootKey(damaged.root);
          if (browserDir(home, damaged.root) === dirname(file))
            detail = '目录 ' + damaged.root + ' 的浏览器项目 ' + projectLabel(damaged.site, damaged.page!.projectId) +
              ' 存在损坏或不可读取的待核验记录。';
        }
      } catch { /* Keep the generic message if identity cannot be checked. */ }
      problems.push(detail);
    }
  }
  return { bindings, problems };
}

/** Caller must provide the configured site and project identity. */
export async function browserRevision(
  home: string,
  root: string,
  site: string,
  projectId: string,
): Promise<string> {
  rootKey(root);
  if (!validOrigin(site) || !objectId(projectId)) throw invalid();
  const workspace = basename(browserDir(home, root));
  const project = 'project-' + sha(JSON.stringify([site, projectId]));
  const record = await browserRecord(home, workspace, project);
  if (
    record &&
    (record.config.root !== root || record.config.site !== site || record.config.projectId !== projectId)
  )
    throw invalid();
  return record?.revision ?? '';
}

function resetFile(home: string, root: string) {
  rootKey(root);
  return join(browserDir(home, root), 'reset.json');
}
type ResetState = { id: string; projects: Record<string, string>; gitProject?: string };
async function resetState(home: string, root: string): Promise<ResetState | undefined> {
  const file = resetFile(home, root);
  if (!await rawRevision(file)) return;
  const state = await read<ResetState>(file);
  if ((state?.id !== '' && !uuid(state?.id)) || !state.projects || typeof state.projects !== 'object' ||
      Array.isArray(state.projects) ||
      (state.gitProject !== undefined &&
        (typeof state.gitProject !== 'string' || !/^[a-f0-9]{64}$/.test(state.gitProject))) ||
      Object.entries(state.projects).some(([k, v]) => !/^[a-f0-9]{64}$/.test(k) || !uuid(v))) throw invalid();
  return state;
}

/** Generation is stable until the user explicitly starts this browser project over. */
export async function browserResetId(home: string, root: string, site: string, projectId: string): Promise<string> {
  if (!validOrigin(site) || !objectId(projectId)) throw invalid();
  return (await resetState(home, root))?.projects[sha(JSON.stringify([site, projectId]))] ?? '';
}

/** A reset of either connection means the next Git connection starts in preview. */
export async function gitResetId(home: string, root: string): Promise<string> {
  return (await resetState(home, root))?.id ?? '';
}

/** An old root-wide marker without project identity cannot activate a binding. */
export async function gitResetMatches(home: string, root: string, site: string, projectId: string): Promise<boolean> {
  if (!validOrigin(site) || !objectId(projectId)) throw invalid();
  const state = await resetState(home, root);
  return !!state?.id && state.gitProject === sha(JSON.stringify([site, projectId]));
}

/** The caller holds the workspace lock after saving a new preview binding. */
export async function consumeGitResetId(home: string, root: string, expected: string): Promise<void> {
  if (!uuid(expected)) throw invalid();
  const state = await resetState(home, root);
  if (!state || state.id !== expected) throw invalid();
  const { gitProject: _gitProject, ...remaining } = state;
  await atomic(resetFile(home, root), serialize({ ...remaining, id: '' }));
}

export async function assertNoPending(home: string, root: string): Promise<void> {
  const key = rootKey(root);
  if (await exists(join(browserDir(home, root), 'pending.json')))
    throw Error('浏览器同步待核验，请先重新连接并核对。');
  if ((await gitRecords(home)).some((g) => rootKey(g.binding.root) === key && g.binding.pending))
    throw Error('Git 同步待核验，请先回到对应项目核对。');
}

/** Acquire workspace locks in deterministic order; caller holds them through its mutation. */
export async function withBindingRoots<T>(home: string, roots: string[], fn: () => Promise<T>): Promise<T> {
  const unique = new Map<string, string>();
  for (const root of roots) {
    const key = rootKey(root);
    unique.set(key, root);
  }
  const dirs = [...unique.values()].map((root) => browserDir(home, root)).sort();
  const lock = (index: number): Promise<T> =>
    index === dirs.length
      ? fn()
      : withLock(dirs[index]!, async () => {
          if (await exists(join(dirs[index]!, 'pending.json')))
            throw Error('浏览器同步待核验，请先重新连接并核对。');
          return lock(index + 1);
        });
  return lock(0);
}

/** Serialize binding changes across projects; never hold over UI or network operations. */
export async function withBindingIndex<T>(home: string, fn: () => Promise<T>): Promise<T> {
  return withLock(join(home, 'binding-index'), fn);
}

function recordLocation(home: string, expected: BindingInfo) {
  rootKey(expected.root);
  if (
    !objectId(expected.projectId) ||
    !validOrigin(expected.site) ||
    !/^[a-f0-9]{64}$/.test(expected.revision) ||
    !['git', 'browser'].includes(expected.kind) ||
    (expected.kind === 'git' && expected.site !== CLOUD)
  )
    throw invalid();
  if (expected.kind === 'git') {
    const store = new Store(home, expected.projectId);
    return { dir: store.dir, file: join(store.dir, 'binding.json') };
  }
  const dir = join(
    browserDir(home, expected.root),
    'project-' + sha(JSON.stringify([expected.site, expected.projectId])),
  );
  return { dir, file: join(dir, 'files.json') };
}

async function verifyExpected(home: string, expected: BindingInfo) {
  const { file } = recordLocation(home, expected);
  await assertNoPending(home, expected.root);
  if (expected.kind === 'git') {
    const binding = await new Store(home, expected.projectId).config();
    if (!binding || binding.root !== expected.root || binding.pending) throw invalid();
  } else if (
    (await browserRevision(home, expected.root, expected.site, expected.projectId)) !== expected.revision
  ) {
    throw invalid();
  }
  if ((await rawRevision(file)) !== expected.revision) throw invalid();
}

/** Caller holds index and all affected workspace locks. */
export async function withReleaseBindingLocks<T>(
  home: string,
  expected: BindingInfo[],
  fn: () => Promise<T>,
): Promise<T> {
  const dirs = expected.map((item) => recordLocation(home, item).dir).sort();
  if (new Set(dirs).size !== dirs.length) throw invalid();
  const lock = (index: number): Promise<T> =>
    index === dirs.length
      ? (async () => {
          await listBindings(home);
          for (const item of expected) await verifyExpected(home, item);
          const scope = { active: true, dirs: new Set(dirs) };
          try {
            return await releaseScope.run(scope, fn);
          } finally {
            scope.active = false;
          }
        })()
      : withLock(dirs[index]!, () => lock(index + 1));
  return lock(0);
}

/** Caller holds index, affected workspace locks and this record's project lock. */
export async function releaseBindingPrelocked(
  home: string,
  expected: BindingInfo,
): Promise<() => Promise<void>> {
  await verifyExpected(home, expected);
  const { file, dir } = recordLocation(home, expected);
  const scope = releaseScope.getStore();
  if (!scope?.active || !scope.dirs.has(dir)) throw invalid();
  const archived = await archiveFile(file, dir);
  return async () => {
    if (!scope.active || releaseScope.getStore() !== scope) throw invalid();
    if ((await exists(file)) || (await rawRevision(archived)) !== expected.revision) throw invalid();
    // link fails atomically if another writer has created the original path.
    await link(archived, file);
    await unlink(archived);
  };
}

/** Caller already holds the index and every affected workspace lock. */
export async function releaseBindingLocked(home: string, expected: BindingInfo): Promise<void> {
  await withReleaseBindingLocks(home, [expected], async () => {
    await releaseBindingPrelocked(home, expected);
  });
}

export async function releaseBinding(home: string, expected: BindingInfo): Promise<void> {
  await withBindingIndex(home, () =>
    withBindingRoots(home, [expected.root], () => releaseBindingLocked(home, expected)),
  );
}

/**
 * Reset is an explicit user-confirmed operation. Archive the original records and
 * preserve their bytes; never replay the uncertain operation or touch either document.
 */
async function withResetRecord<T>(
  home: string,
  expected: BindingInfo,
  switching: boolean,
  apply: (record: {
    dir: string;
    file: string;
    base: string;
    pending: Awaited<ReturnType<typeof browserPending>>;
    ownPending: boolean;
    priorReset: ResetState | undefined;
    inspected: BindingInfo[];
  }) => Promise<T>,
): Promise<T> {
  const { dir, file } = recordLocation(home, expected);
  const base = browserDir(home, expected.root);
  const project = projectGuardDir(home, expected.site, expected.projectId);
  return withBindingIndex(home, () => withLock(project, () => withLock(base, () => withLock(dir, async () => {
    const pending = expected.kind === 'browser' ? await browserPending(home, expected.root) : undefined;
    const inspection = switching
      ? await inspectBindings(home)
      : { bindings: await listBindings(home), problems: [] };
    if (inspection.problems.length) throw invalid();
    const current = inspection.bindings.find((b) => !b.synthetic && b.kind === expected.kind && b.site === expected.site &&
      b.projectId === expected.projectId && b.root === expected.root);
    const ownPending = expected.kind === 'browser' && pending?.job.site === expected.site &&
      pending.job.page.projectId === expected.projectId;
    if (expected.synthetic) {
      if (expected.kind !== 'browser' || current || !ownPending ||
          expected.revision !== pending.revision || expected.pendingRevision !== pending.revision ||
          await rawRevision(file)) throw invalid();
    } else {
      if (!current || current.revision !== expected.revision || current.pending !== expected.pending ||
          current.pendingRevision !== expected.pendingRevision) throw invalid();
      if (expected.kind === 'browser' && (pending?.revision !== expected.pendingRevision))
        throw invalid();
      if (await rawRevision(file) !== expected.revision) throw invalid();
    }
    return apply({ dir, file, base, pending, ownPending, priorReset: await resetState(home, expected.root),
      inspected: inspection.bindings });
  }))));
}

function nextResetState(prior: ResetState | undefined, expected: Pick<BindingInfo, 'site' | 'projectId'>): ResetState {
  const key = sha(JSON.stringify([expected.site, expected.projectId]));
  const state: ResetState = { id: randomUUID(), projects: { ...prior?.projects }, gitProject: key };
  state.projects[key] = randomUUID();
  return state;
}

/** Invalidate old browser comparisons after the user confirms a transport switch. */
export async function markBrowserSwitch(home: string, root: string, site: string, projectId: string): Promise<void> {
  const project = projectGuardDir(home, site, projectId), base = browserDir(home, root);
  rootKey(root);
  return withBindingIndex(home, () => withLock(project, () => withLock(base, async () => {
    const inspection = await inspectBindings(home);
    if (inspection.problems.length) throw invalid();
    const pending = inspection.bindings.some((item) => item.pendingSummary &&
      (rootKey(item.root) === rootKey(root) || (item.site === site && item.projectId === projectId)));
    if (pending) throw Error('项目或当前目录存在待核验操作，请先核对或归档。');
    await atomic(resetFile(home, root),
      serialize(nextResetState(await resetState(home, root), { site, projectId })));
  })));
}

type ArchivedRecord = { from: string; archived: string; revision: string };
async function restoreArchived(moved: ArchivedRecord[]) {
  for (const item of moved.reverse()) {
    if (await exists(item.from) || await rawRevision(item.archived) !== item.revision)
      throw Error('操作未完成，记录已保留在本机归档中，请检查绑定管理。');
    await link(item.archived, item.from);
    await unlink(item.archived);
  }
}

/** Preserve backup identity while making every previously prepared Git draft stale. */
export function previewGitBinding(current: Binding): Binding {
  if (current.pending) throw Error('存在待核验操作，请先核对或归档。');
  return {
    ...current, generation: randomUUID(), paused: true, mode: 'preview',
    pairs: current.pairs.map(({ base: _base, hold: _hold, verified: _verified, revision: _revision, ...item }) =>
      ({ ...item, draftId: randomUUID() })),
    checked: undefined, nextAttempt: undefined, failures: undefined, needsAuth: undefined,
  };
}

/** Archive the confirmed old records, roll back if replacement or marker fails. */
async function replaceForRecovery(home: string, expected: BindingInfo, switching: boolean): Promise<void> {
  if (switching && (!expected.pendingSummary || !expected.pendingRevision)) throw invalid();
  return withResetRecord(home, expected, switching, async ({ dir, file, base, pending, ownPending, priorReset, inspected }) => {
    const affected = inspected.filter((item) =>
      rootKey(item.root) === rootKey(expected.root) && item.pendingSummary);
    if (switching && (affected.length !== 1 || affected[0]!.kind !== expected.kind ||
        affected[0]!.site !== expected.site || affected[0]!.projectId !== expected.projectId ||
        affected[0]!.revision !== expected.revision ||
        affected[0]!.pendingRevision !== expected.pendingRevision ||
        JSON.stringify(affected[0]!.pendingSummary) !== JSON.stringify(expected.pendingSummary)))
      throw Error('待核验记录已变化，或同一目录还有其他待核验记录，请重新检查。');
    if (switching && expected.kind === 'browser' && (!ownPending || !pending)) throw invalid();
    let replacement: string | undefined;
    if (switching && !expected.synthetic && expected.kind === 'browser') {
      const config = await read<Config>(file);
      replacement = serialize({ ...config, revision: randomUUID(), mode: 'preview' });
    } else if (switching && expected.kind === 'git') {
      const current = await new Store(home, expected.projectId).config();
      if (!current?.pending || expected.pendingRevision !== expected.revision) throw invalid();
      const { pending: _pending, ...retained } = current;
      replacement = serialize(previewGitBinding(retained));
    }
    const moved: ArchivedRecord[] = [];
    let wroteReplacement = false;
    try {
      if (!expected.synthetic)
        moved.push({ from: file, archived: await archiveFile(file, dir), revision: expected.revision });
      if (ownPending && pending) {
        const from = browserPendingPath(home, expected.root);
        moved.push({ from, archived: await archiveFile(from, base), revision: pending.revision });
      }
      if (replacement !== undefined) {
        await atomic(file, replacement);
        wroteReplacement = true;
      }
      await atomic(resetFile(home, expected.root), serialize(nextResetState(priorReset, expected)));
    } catch (error) {
      if (wroteReplacement) {
        if (await rawRevision(file) !== sha(replacement!))
          throw Error('操作未完成，记录已保留在本机归档中，请检查绑定管理。');
        await unlink(file);
      }
      await restoreArchived(moved);
      throw error;
    }
  });
}

/**
 * Reset is an explicit user-confirmed operation. Archive the original records and
 * preserve their bytes; never replay the uncertain operation or touch either document.
 */
export async function resetBinding(home: string, expected: BindingInfo): Promise<void> {
  return replaceForRecovery(home, expected, false);
}

/** Preserve the source mapping while archiving its exact uncertain operation. */
export async function archiveForSwitch(home: string, expected: BindingInfo): Promise<void> {
  return replaceForRecovery(home, expected, true);
}

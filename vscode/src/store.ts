import { join } from 'node:path';
import { mkdir, readFile, readdir, open, unlink, link, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { atomic, missing, sha, tex, uniquePaths } from './local';
import { projectId } from './git';
import { validTypes, type FileType } from '../../src/shared/file-types';

export type Mode = 'auto' | 'receive' | 'preview';
export interface Pair {
  id: string;
  /** Separates review drafts after a connection switch without changing backup identity. */
  draftId?: string;
  local: string;
  cloud: string;
  base?: string;
  shelved?: boolean;
  verified?: number;
  revision?: string;
  hold?: string;
}
export interface Step {
  id: string;
  local: string;
  cloud: string;
  beforeLocal: string;
  beforeRemote: string;
  target: string;
}
export interface Journal {
  id: string;
  time: number;
  head: string;
  root?: string;
  commit?: string;
  steps: Step[];
  mode: Mode;
  manual: boolean;
}
export interface Binding {
  version: 1;
  project: string;
  root: string;
  /** Distinguishes a newly created binding from an old window's binding. */
  generation?: string;
  pairs: Pair[];
  types?: FileType[];
  mode: Mode;
  minutes: number;
  paused: boolean;
  pending?: Journal;
  checked?: number;
  nextAttempt?: number;
  failures?: number;
  needsAuth?: boolean;
  branch?: string;
}
export function binding(project: string, root: string): Binding {
  return {
    version: 1,
    project: projectId(project),
    root,
    generation: randomUUID(),
    pairs: [],
    mode: 'auto',
    minutes: 5,
    paused: false,
  };
}
// Older installations did not store a generation. Their existing sessions
// remain compatible until the binding is replaced by a freshly generated one.
export function bindingGeneration(b: Binding): string {
  return b.generation ?? 'legacy';
}
export function pair(local: string, cloud: string): Pair {
  return { id: randomUUID(), local: tex(local), cloud: tex(cloud) };
}
export function setPairs(b: Binding, pairs: Pair[]) {
  if (b.pending) throw new Error('还有未核对的操作，请先同步。');
  uniquePaths(pairs.map((p) => tex(p.local)));
  uniquePaths(pairs.map((p) => tex(p.cloud)));
  b.pairs = pairs.map(
    (p) => b.pairs.find((x) => x.local === p.local && x.cloud === p.cloud) ?? pair(p.local, p.cloud),
  );
}
function valid(b: Binding, id: string) {
  if (
    b.version !== 1 ||
    b.project !== id ||
    !['auto', 'receive', 'preview'].includes(b.mode) ||
    !(Number.isFinite(b.minutes) && b.minutes >= 1) ||
    typeof b.paused !== 'boolean' ||
    !b.root ||
    (b.generation !== undefined && !/^[a-f0-9-]{36}$/.test(b.generation)) ||
    (b.types !== undefined && !validTypes(b.types)) ||
    !Array.isArray(b.pairs)
  )
    throw new Error('项目记录无效，请检查备份。');
  for (const p of b.pairs)
    if (!/^[a-f0-9-]{36}$/.test(p.id) ||
        (p.draftId !== undefined && !/^[a-f0-9-]{36}$/.test(p.draftId)) ||
        (p.base !== undefined && typeof p.base !== 'string'))
      throw new Error('配对记录损坏。');
  uniquePaths(b.pairs.map((x) => tex(x.local)));
  uniquePaths(b.pairs.map((x) => tex(x.cloud)));
  if (
    b.pending &&
    (!b.pending.steps.length ||
      b.pending.steps.some(
        (t) => !b.pairs.some((p) => p.id === t.id && p.local === t.local && p.cloud === t.cloud),
      ))
  )
    throw new Error('未完成的任务与文件配对不匹配。');
  return b;
}
export type RecordData = { version: 1; data: string; hash: string };
export function serialize(x: unknown) {
  const data = JSON.stringify(x);
  return JSON.stringify({ version: 1, data, hash: sha(data) });
}
export async function read<T>(path: string): Promise<T> {
  const r: RecordData = JSON.parse(await readFile(path, 'utf8'));
  if (r.version !== 1 || sha(r.data) !== r.hash) throw new Error('记录校验失败，已停止自动写入。');
  return JSON.parse(r.data);
}
export class Store {
  readonly dir: string;
  constructor(
    private readonly home: string,
    readonly id: string,
  ) {
    this.dir = join(home, projectId(id));
  }
  async config() {
    try {
      return valid(await read<Binding>(join(this.dir, 'binding.json')), this.id);
    } catch (e) {
      if (missing(e)) return undefined;
      throw e;
    }
  }
  async save(b: Binding) {
    await atomic(join(this.dir, 'binding.json'), serialize(valid(b, this.id)));
  }
  async archive(j: Journal) {
    const dir = join(this.dir, 'history');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await atomic(join(dir, j.time + '-' + j.id + '.json'), serialize(j));
  }
  async history() {
    const dir = join(this.dir, 'history');
    try {
      return (await readdir(dir))
        .filter((f) => /^\d+-[\da-f-]+\.json$/.test(f))
        .sort()
        .reverse();
    } catch (e) {
      if (missing(e)) return [];
      throw e;
    }
  }
  async backup(file: string) {
    if (!(await this.history()).includes(file)) throw new Error('备份不存在。');
    return read<Journal>(join(this.dir, 'history', file));
  }
  async log(msg: string) {
    const file = join(this.dir, 'events.log');
    const old = await readFile(file, 'utf8').catch(() => '');
    await atomic(
      file,
      (new Date().toISOString() + '  ' + msg + '\n' + old).split('\n').slice(0, 200).join('\n'),
    );
  }
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(this.dir, fn);
  }
  async withWorkspace<T>(root: string, fn: () => Promise<T>) {
    const dir = browserDir(this.home, root);
    return withLock(dir, async () => {
      try {
        await readFile(join(dir, 'pending.json'));
        throw new Error('浏览器同步待核验，请先重新连接浏览器并核对。');
      } catch (e) { if (!missing(e)) throw e; }
      return fn();
    });
  }
}

export const browserDir = (home: string, root: string) =>
  join(home, 'browser', sha(root.normalize('NFC').toLowerCase()));

export async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, 'writer.lock');
  const ownerFile = lock + '.' + randomUUID();
  await writeFile(ownerFile, String(process.pid), { flag: 'wx', mode: 0o600 });
  try {
    await link(ownerFile, lock);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const owner = Number(await readFile(lock, 'utf8').catch(() => ''));
    if (Number.isSafeInteger(owner) && owner > 0) {
      try {
        process.kill(owner, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          // Reclaim a dead process once; recheck under an exclusive recovery lock.
          const recovery = await open(lock + '.recover', 'wx', 0o600);
          try {
            if (Number(await readFile(lock, 'utf8')) === owner) await unlink(lock);
          } finally {
            await recovery.close();
            await unlink(lock + '.recover');
          }
          return withLock(dir, fn);
        }
      }
    }
    throw new Error('项目正在另一个任务或窗口中同步。');
  } finally {
    await unlink(ownerFile);
  }
  try {
    return await fn();
  } finally {
    await unlink(lock);
  }
}

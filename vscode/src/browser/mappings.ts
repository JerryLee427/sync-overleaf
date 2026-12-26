import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { clean, fold, safeTex, validFile, SITE, allowedSite, uuid, type RemoteFile } from '../../../src/browser/protocol';
import { atomic, missing, sha, tex, uniquePaths } from '../local';
import { browserDir, read, serialize, withLock, type Mode } from '../store';
import { validTypes, type FileType } from '../../../src/shared/file-types';

export interface Mapping extends RemoteFile {
  local: string;
}
export interface Config {
  site: string;
  projectId: string;
  root: string;
  revision: string;
  mode: Mode;
  pairs: Mapping[];
  excluded: string[];
  types?: FileType[];
  /** The project reset generation for which this mapping was last reviewed. */
  resetId?: string;
}
export { clean };
export function localList(names: string[]) {
  return clean(names.map((path, i) => ({ path, documentId: String(i) }))).map((f) => f.path);
}
export function recommend(
  locals: string[],
  files: RemoteFile[],
  pairs: Mapping[],
  excluded: string[],
  byName: boolean,
) {
  const taken = new Set([...excluded, ...pairs.map((p) => p.local)].map(fold));
  const used = new Set(pairs.map((p) => fold(p.path))),
    ids = new Set(pairs.map((p) => p.documentId));
  const byPath = new Map(files.map((f) => [f.path, f]));
  const unique = new Map<string, RemoteFile | null>(),
    counts = new Map<string, number>();
  for (const f of files) {
    const name = basename(f.path);
    unique.set(name, unique.has(name) ? null : f);
  }
  for (const path of locals) {
    const name = basename(path);
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const result: Mapping[] = [];
  for (const local of locals) {
    if (taken.has(fold(local))) continue;
    const name = basename(local);
    const file = byPath.get(local) ?? (byName && counts.get(name) === 1 && unique.get(name));
    if (file && !used.has(fold(file.path)) && !ids.has(file.documentId)) result.push({ local, ...file });
  }
  return result;
}
export class ConfigStore {
  private dir: string;
  private file: string;
  constructor(
    home: string,
    readonly root: string,
    readonly projectId: string,
    readonly site: string = SITE,
  ) {
    if (!allowedSite(site)) throw Error('不支持的站点。');
    this.dir = join(browserDir(home, root), 'project-' + sha(JSON.stringify([site, projectId])));
    this.file = join(this.dir, 'files.json');
  }
  private validate(c: Config) {
    if (
      c.root !== this.root ||
      c.site !== this.site ||
      c.projectId !== this.projectId ||
      !uuid(c.revision) ||
      !['preview', 'receive', 'auto'].includes(c.mode) ||
      !Array.isArray(c.excluded) ||
      !Array.isArray(c.pairs) ||
      (c.resetId !== undefined && !uuid(c.resetId)) ||
      (c.types !== undefined && !validTypes(c.types)) ||
      c.excluded.some((p) => !safeTex(p)) ||
      c.pairs.some((p) => !safeTex(p.local) || !validFile(p)) ||
      clean(c.pairs).length !== c.pairs.length
    )
      throw Error('项目配对记录异常，请检查备份。');
    uniquePaths(c.pairs.map((p) => tex(p.local)));
    return c;
  }
  async load() {
    try {
      return this.validate(await read<Config>(this.file));
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }
  async locked<T>(expected: Config | undefined, fn: () => Promise<T>) {
    return withLock(this.dir, async () => {
      if ((await this.load())?.revision !== expected?.revision)
        throw Error('其他窗口已调整配对或模式，请重新连接。');
      return fn();
    });
  }
  save(prev: Config | undefined, pairs: Mapping[], excluded: string[], mode: Mode, types = prev?.types,
    resetId = prev?.resetId) {
    return this.locked(prev, async () => {
      const next = this.validate({
        site: this.site,
        root: this.root,
        projectId: this.projectId,
        revision: randomUUID(),
        pairs,
        excluded,
        mode,
        ...(types === undefined ? {} : { types }),
        ...(resetId === undefined ? {} : { resetId }),
      });
      await atomic(this.file, serialize(next));
      return next;
    });
  }
  restore(expected: Config, previous: Config | undefined) {
    return this.locked(expected, async () => {
      if (previous) await atomic(this.file, serialize(this.validate(previous)));
      else await unlink(this.file);
    });
  }
}

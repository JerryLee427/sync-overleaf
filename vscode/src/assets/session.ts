import * as v from 'vscode';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { assertNoPending, listBindings, projectGuardDir, withBindingIndex } from '../bindings';
import { browserDir, withLock } from '../store';
import type { AssetRemote, AssetSession } from './types';

type Connection = {
  home: string;
  root: string;
  kind: AssetSession['kind'];
  site: string;
  projectId: string;
  remote: AssetRemote;
  verify: () => Promise<void>;
  gitDir?: string;
};
const folded = (path: string) => path.normalize('NFC').toLowerCase();
/** Resolve existing ancestors even when the chosen file does not exist yet. */
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonical(parent), basename(path));
  }
}
function canonicalSync(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(canonicalSync(parent), basename(path));
  }
}

/** Use the same binding and project locks as text synchronization. */
export function assetSession(connection: Connection): AssetSession {
  const { home, root, site, projectId, kind, remote, verify, gitDir } = connection;
  const records = () => listBindings(home);
  const current = async () => {
    await verify();
    await assertNoPending(home, root);
    const all = await records();
    if (all.some((item) => item.pending && (folded(item.root) === folded(root) ||
      (item.site === site && item.projectId === projectId))))
      throw Error('当前目录或项目存在待核验操作，请先核对。');
  };
  return {
    home, root, site, projectId, kind, remote, current,
    dirty: (absolutePath) => v.workspace.textDocuments.some((doc) => {
      if (doc.uri.scheme !== 'file' || !doc.isDirty) return false;
      if (folded(doc.uri.fsPath) === folded(absolutePath)) return true;
      try { return folded(canonicalSync(doc.uri.fsPath)) === folded(absolutePath); }
      catch { return false; }
    }),
    protectedPaths: async () => {
      const all = await records();
      return {
        local: await Promise.all(all.flatMap((record) =>
          record.pairs.map((pair) => canonical(join(record.root, pair.local))))),
        remote: all.filter((record) => record.site === site && record.projectId === projectId)
          .flatMap((record) => record.pairs.map((pair) => pair.path)),
      };
    },
    withWriteLock: async <T>(work: () => Promise<T>, localTarget?: string) =>
      withBindingIndex(home, () => withLock(projectGuardDir(home, site, projectId), async () => {
        const all = await records();
        const contains = (parent: string, child: string) => {
          const path = relative(folded(parent), folded(child));
          return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith('../') && !path.startsWith('..\\'));
        };
        const canonicalTarget = localTarget ? await canonical(localTarget) : undefined;
        const roots = new Map(await Promise.all(all.map(async (record) =>
          [record.root, await canonical(record.root)] as const)));
        const affected = all.filter((record) =>
          (record.site === site && record.projectId === projectId) ||
          (!!canonicalTarget && (contains(roots.get(record.root)!, canonicalTarget) ||
            contains(canonicalTarget, roots.get(record.root)!))));
        const dirs = [...new Set([root, ...affected.map((record) => record.root)]
          .map((workspace) => browserDir(home, workspace)))].sort();
        const lock = (index: number): Promise<T> => index === dirs.length ? run() :
          withLock(dirs[index]!, () => lock(index + 1));
        const run = async () => {
          await current();
          if (gitDir) return withLock(gitDir, work);
          return work();
        };
        return lock(0);
      })),
  };
}

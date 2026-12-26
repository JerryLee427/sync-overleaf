import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { realpath } from 'node:fs/promises';
import { listBindings, withBindingIndex, withBindingRoots } from '../bindings';
import { sha } from '../local';
import { AssetHistory } from './history';
import { directory, maybeRead, targetFile, writeLocal } from './local';

const folded = (value: string) => value.normalize('NFC').toLowerCase();
function contains(root: string, path: string) {
  const part = relative(folded(root), folded(path));
  return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith('../') && !part.startsWith('..\\'));
}

/** Safe local export for both text and raw-byte backup files. */
export async function inspectBackupDestination(path: string, dirty: (path: string) => boolean) {
  const dir = await directory(dirname(path));
  const name = basename(path);
  const target = await targetFile(dir, name);
  if (dirty(target)) throw Error('目标文件有未保存的更改，请先保存。');
  const before = await maybeRead(target);
  return { dir, name, target, beforeHash: before ? sha(before) : null };
}

export async function writeBackupDestination(
  home: string, destination: Awaited<ReturnType<typeof inspectBackupDestination>>, bytes: Buffer,
  dirty: (path: string) => boolean,
) {
  const canonicalHome = await realpath(home).catch(() => home);
  if (contains(canonicalHome, destination.target)) throw Error('请选择插件数据目录以外的保存位置。');
  await withBindingIndex(home, async () => {
    const all = await listBindings(home);
    const canonicalRoot = async (path: string) => realpath(path).catch(() => path);
    const roots = [...new Set((await Promise.all(all.map(async x =>
      contains(await canonicalRoot(x.root), destination.target) ? x.root : undefined))).filter((x): x is string => !!x))];
    await withBindingRoots(home, roots, async () => {
      const fresh = await listBindings(home);
      const normalized = await Promise.all(fresh.map(async x => ({ ...x, canonicalRoot: await canonicalRoot(x.root) })));
      if (normalized.some(x => x.pairs.some(pair => folded(join(x.canonicalRoot, pair.local)) === folded(destination.target))))
        throw Error('目标已参与文本同步，请选择其他保存位置。');
      if (normalized.some(x => x.pending && contains(x.canonicalRoot, destination.target)))
        throw Error('目标目录存在待核验的同步，请先核对。');
      const pending = await new AssetHistory(home).listAllUncertain();
      const pendingLocal = await Promise.all(pending.filter(x => x.direction === 'download').map(async x =>
        join(await canonicalRoot(dirname(x.local)), basename(x.local))));
      if (pendingLocal.some(path => folded(path) === folded(destination.target)))
        throw Error('目标文件存在待核验的传输，请先核对。');
      await writeLocal(destination.dir, destination.name, bytes, destination.beforeHash, dirty);
    });
  });
}

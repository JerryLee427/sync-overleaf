import { GitFailure, Remote } from '../git';
import { safePath } from '../local';
import { UncertainWrite, type AssetListing, type AssetRemote } from './types';

/** Git snapshots identify file contents without exposing the repository to the webview. */
export function gitAssetRemote(remote: Remote): AssetRemote {
  return {
    async list(): Promise<AssetListing> {
      const snapshot = await remote.fetch(), folders = new Set<string>();
      const files = [...snapshot.files].map(([path, file]) => {
        const parts = path.split('/');
        parts.pop();
        while (parts.length) {
          folders.add(parts.join('/'));
          parts.pop();
        }
        return { path, version: file.oid };
      });
      return { files, folders: [...folders].sort() };
    },
    async read(path, version) {
      safePath(path);
      const snapshot = await remote.fetch(), file = snapshot.files.get(path);
      if (!file || file.oid !== version) throw Error('网页文件已变化，请重新检查。');
      return remote.read(snapshot, path);
    },
    async write(path, data, expected) {
      safePath(path);
      const snapshot = await remote.fetch(), file = snapshot.files.get(path);
      if ((file?.oid ?? null) !== expected) throw Error('网页文件已变化，请重新检查。');
      if (file && (await remote.read(snapshot, path)).equals(data)) return;
      const commit = await remote.prepareAsset(snapshot, path, data);
      try {
        await remote.push(snapshot, commit);
      } catch (error) {
        if (error instanceof GitFailure && error.kind === 'rejected') throw error;
        throw new UncertainWrite('网页写入结果未知，请核验后再操作。');
      }
      try {
        const after = await remote.fetch(), result = after.files.get(path);
        if (!result || !(await remote.read(after, path)).equals(data))
          throw Error('回读内容与目标不同');
      } catch {
        throw new UncertainWrite('网页写入已提交，但回读未确认，请核验后再操作。');
      }
    },
  };
}

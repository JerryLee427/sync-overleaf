import { safePath, uniquePaths } from '../local';
import { UncertainWrite, type AssetRemote } from '../assets/types';
import type { Link } from './transport';

const limit = 50 * 1024 * 1024;
const chunkSize = 192 * 1024;

/** Use only the currently authenticated project-scoped browser session. */
export function browserAssetRemote(link: Link, projectId: string): AssetRemote {
  if (!link.connected || link.scope !== 'project') throw Error('请先连接整个浏览器项目。');
  const ask = async (request: Parameters<Link['request']>[0]) => {
    if (!link.connected || link.scope !== 'project') throw Error('浏览器连接已断开，请重新连接。');
    const result = await link.request(request);
    if (result.kind === 'asset-error') {
      if (result.uncertain) throw new UncertainWrite(result.reason);
      throw Error(result.reason);
    }
    return result;
  };
  return {
    async list() {
      const result = await ask({ kind: 'asset-list' });
      if (result.kind !== 'asset-tree' || result.projectId !== projectId) throw Error('网页项目身份不匹配。');
      for (const f of result.files) {
        safePath(f.path);
        if (!/^(?:doc|file):[a-f0-9]{24}:(?:[a-f0-9]{40,64})?$/i.test(f.version)) throw Error('网页文件版本无效。');
      }
      for (const p of result.folders) safePath(p);
      uniquePaths([...result.files.map(f => f.path)]);
      return { files: result.files, folders: result.folders };
    },
    async read(path, version) {
      safePath(path);
      let id = '';
      try {
        const opened = await ask({ kind: 'asset-open', path, version });
        if (opened.kind !== 'asset-opened' || opened.size > limit) throw Error('网页文件读取失败。');
        id = opened.id;
        const chunks: Buffer[] = [];
        let total = 0, done = false;
        while (!done) {
          const data = await ask({ kind: 'asset-read', id, offset: total });
          if (data.kind !== 'asset-data' || data.id !== id || data.offset !== total) throw Error('网页文件读取顺序无效。');
          const bytes = Buffer.from(data.data, 'base64');
          if (bytes.toString('base64') !== data.data || bytes.length > chunkSize ||
              total + bytes.length > opened.size || (!data.done && !bytes.length)) throw Error('网页文件数据无效。');
          chunks.push(bytes);
          total += bytes.length;
          done = data.done;
        }
        if (total !== opened.size) throw Error('网页文件读取不完整。');
        return Buffer.concat(chunks, total);
      } finally {
        if (id) await ask({ kind: 'asset-close', id }).catch(() => {});
      }
    },
    async write(path, data, expected) {
      safePath(path);
      if (data.length > limit) throw Error('网页文件超过 50 MiB。');
      let id = '', sent = false;
      try {
        const started = await ask({ kind: 'asset-start', path, size: data.length, expected });
        if (started.kind !== 'asset-started') throw Error('无法准备网页上传。');
        id = started.id;
        for (let offset = 0; offset < data.length; offset += chunkSize) {
          const result = await ask({ kind: 'asset-chunk', id, offset, data: data.subarray(offset, offset + chunkSize).toString('base64') });
          if (result.kind !== 'ok') throw Error('网页上传片段未确认。');
        }
        sent = true;
        const result = await ask({ kind: 'asset-commit', id });
        if (result.kind !== 'ok') throw new UncertainWrite('网页上传结果未知，请先核验。');
      } catch (e) {
        if (sent && !(e instanceof UncertainWrite)) {
          // A stale/preflight rejection is explicitly returned by the browser;
          // a lost socket after commit cannot establish the result.
          if (!link.connected) throw new UncertainWrite('网页上传结果未知，请先核验。');
        }
        throw e;
      } finally {
        if (id && link.connected) await ask({ kind: 'asset-close', id }).catch(() => {});
      }
    },
  };
}

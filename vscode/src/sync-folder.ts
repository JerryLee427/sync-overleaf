import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';

export type SyncFolder = { root: string; relative: string };

const invalid = () => new Error('同步文件夹不存在、位置已变化或不在当前工作区内，请重新选择。');

function parts(value: unknown): string[] {
  if (value === undefined || value === '') return [];
  if (typeof value !== 'string' || value.length > 4096 || value.startsWith('/') || value.includes('\\')) throw invalid();
  const result = value.split('/');
  if (result.some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part) || /[:\x00-\x1f\x7f]|[. ]$/.test(part))) throw invalid();
  return result;
}

async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
}

/** Resolve the stored relative folder without silently falling back to the workspace. */
export async function resolveSyncFolder(workspace: string, saved: unknown): Promise<SyncFolder> {
  const segments = parts(saved);
  try {
    if (!isAbsolute(workspace) || resolve(workspace) !== workspace) throw invalid();
    await directory(workspace);
    if (await realpath(workspace) !== workspace) throw invalid();
    let root = workspace;
    for (const segment of segments) {
      root = join(root, segment);
      await directory(root);
      if (await realpath(root) !== root) throw invalid();
    }
    return { root, relative: segments.join('/') };
  } catch {
    throw invalid();
  }
}

/** Accept a directory chosen in the native dialog, including platform workspace aliases. */
export async function selectSyncFolder(workspace: string, chosen: string): Promise<SyncFolder> {
  try {
    if (typeof chosen !== 'string' || !isAbsolute(chosen) || chosen.includes('\0')) throw invalid();
    const normalized = resolve(chosen);
    // Find the path component representing the workspace itself. Ancestor aliases
    // such as macOS /var -> /private/var are harmless, links inside it are not.
    let anchor = normalized;
    for (;;) {
      const info = await lstat(anchor);
      if (!info.isSymbolicLink() && info.isDirectory() && await realpath(anchor) === workspace) break;
      const parent = dirname(anchor);
      if (parent === anchor) throw invalid();
      anchor = parent;
    }
    const local = relativePath(anchor, normalized);
    if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) throw invalid();
    return await resolveSyncFolder(workspace, local.split(sep).join('/'));
  } catch {
    throw invalid();
  }
}

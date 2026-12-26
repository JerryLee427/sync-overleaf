import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, link, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { safePath, sha } from '../local';
import type { LocalSelection } from './types';
import { UncertainWrite } from './types';

const selectedByDefault = (name: string) => /\.(?:pdf|png|jpe?g|gif|webp|svg|eps|tiff?|bmp)$/i.test(name);
const forbidden = (part: string) => /^\.git$/i.test(part);
const privateDirectoryEntry = (part: string) => /^(?:\.ssh|\.aws|\.gnupg|\.env(?:\..*)?)$/i.test(part);
export function assetPath(path: string) {
  safePath(path);
  if (path.split('/').some(forbidden)) throw Error('不传输凭据或 Git 内部文件。');
  return path;
}
export const nameKey = (name: string) => name.normalize('NFC').toLowerCase();
async function statFile(file: string) {
  if (!isAbsolute(file)) throw Error('必须选择本机绝对路径。');
  if (resolve(file).split(sep).some(forbidden)) throw Error('不传输凭据或 Git 内部文件。');
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw Error('只能选择普通文件，不能选择链接。');
  return info;
}
export async function directory(path: string) {
  if (!isAbsolute(path)) throw Error('请选择本机目录。');
  if (resolve(path).split(sep).some(forbidden)) throw Error('不能选择凭据或 Git 内部目录。');
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('请选择真实目录，不能选择链接。');
  return realpath(path);
}
export async function scanLocal(paths: string[], mode: 'files' | 'folder'): Promise<LocalSelection> {
  if (!paths.length || (mode === 'folder' && paths.length !== 1)) throw Error('请选择文件或一个文件夹。');
  const files: LocalSelection['files'] = [], warnings: string[] = [];
  async function add(absolute: string, path: string, selected: boolean) {
    assetPath(path);
    const info = await statFile(absolute);
    const canonical = await realpath(absolute);
    files.push({ id: randomUUID(), absolute: canonical, path, size: info.size, selected });
    if (files.length > 10000) throw Error('选择的文件超过 10000 个。');
  }
  async function walk(root: string, sub: string) {
    const dir = sub ? join(root, ...sub.split('/')) : root;
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const rel = sub ? sub + '/' + item.name : item.name;
      const path = basename(root) + '/' + rel;
      if (item.isSymbolicLink() || forbidden(item.name) || privateDirectoryEntry(item.name)) { warnings.push('已跳过不支持的文件：' + path); continue; }
      try { assetPath(path); } catch { warnings.push('已跳过不支持的文件名：' + path); continue; }
      if (item.isDirectory()) await walk(root, rel);
      else if (item.isFile()) await add(join(dir, item.name), path, selectedByDefault(item.name));
      else warnings.push('已跳过特殊文件：' + path);
    }
  }
  if (mode === 'folder') {
    const root = await directory(paths[0]!);
    assetPath(basename(root));
    await walk(root, '');
  } else {
    for (const file of paths) await add(file, basename(file), true);
  }
  return { mode, files, warnings };
}
export async function readSource(path: string, expectedSize?: number) {
  const before = await statFile(path);
  if ((await realpath(path)) !== path) throw Error('来源文件位置已变化，请重新选择。');
  if (expectedSize !== undefined && before.size !== expectedSize) throw Error('来源文件已变化，请重新选择。');
  const bytes = await readFile(path), after = await statFile(path);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || bytes.length !== after.size)
    throw Error('读取期间来源文件发生变化。');
  return bytes;
}
/** Check each component before joining. Reject symlinks and ambiguous portable names. */
export async function targetFile(root: string, relative: string, create = false) {
  assetPath(relative);
  const base = await directory(root);
  if (base !== root) throw Error('目标目录已变化，请重新选择。');
  const parts = relative.split('/');
  let dir = base;
  for (const part of parts.slice(0, -1)) {
    const names = await readdir(dir);
    const matches = names.filter((n) => nameKey(n) === nameKey(part));
    if (matches.length > 1 || (matches.length === 1 && matches[0] !== part)) throw Error('目标目录存在名称冲突。');
    const next = join(dir, part);
    if (!matches.length) {
      if (!create) return join(base, ...parts);
      await mkdir(next);
    }
    const s = await lstat(next);
    if (!s.isDirectory() || s.isSymbolicLink()) throw Error('目标路径包含链接或非目录。');
    dir = next;
  }
  const filename = parts.at(-1)!;
  const names = await readdir(dir);
  const matches = names.filter((n) => nameKey(n) === nameKey(filename));
  if (matches.length > 1 || (matches.length === 1 && matches[0] !== filename)) throw Error('目标存在名称冲突。');
  const path = join(dir, filename);
  const within = relativePath(base, path);
  if (!within || isAbsolute(within) || within === '..' || within.startsWith('..' + sep))
    throw Error('目标路径不在所选目录内。');
  if (matches.length) await statFile(path);
  return path;
}
export async function maybeRead(path: string) {
  try { return await readSource(path); }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined; throw error; }
}
/** Atomic replacement, with exclusive installation when the target did not exist. */
export async function writeLocal(root: string, relative: string, bytes: Buffer, beforeHash: string | null, dirty: (p: string) => boolean) {
  const target = await targetFile(root, relative, true);
  const tmp = join(dirname(target), '.overleaf-transfer-' + randomUUID() + '.tmp');
  const file = await open(tmp, 'wx', 0o600);
  let written = false;
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    const fresh = await targetFile(root, relative);
    if (fresh !== target || dirty(target)) throw Error('目标文件有未保存的更改。');
    const old = await maybeRead(target);
    if ((old ? sha(old) : null) !== beforeHash) throw Error('目标文件已经变化，请重新检查。');
    if (beforeHash === null) await link(tmp, target);
    else await rename(tmp, target);
    written = true;
    if (sha(await readSource(target)) !== sha(bytes)) throw Error('写入后校验失败，需重新核验。');
  } catch (e) {
    if (written) throw new UncertainWrite('本地文件已写入但校验未完成，请先核验。');
    throw e;
  } finally { await unlink(tmp).catch(() => {}); }
}

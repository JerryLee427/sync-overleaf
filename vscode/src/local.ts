import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { detectPathCollisions, validateRelativePath } from '../../src/core/paths';
import { createIgnoreMatcher } from '../../src/core/ignore';
import { decodeText, encodeText, type DecodedText } from '../../src/core/text';
import type { Remote, Snapshot } from './git';

export function safePath(path: string) {
  if (
    !validateRelativePath(path).ok ||
    path.split('/').some((part) => /^\.git$/i.test(part) || /[:\x00-\x1f]|[. ]$/.test(part))
  )
    throw new Error('路径越界或包含不支持的名称。');
  return path;
}
export function tex(path: string) {
  if (!/\.(?:tex|bib|md|txt|cls)$/i.test(safePath(path))) throw new Error('仅可配对 .tex、.bib、.md、.txt、.cls 文件。');
  return path;
}
export function uniquePaths(paths: string[]) {
  const c = detectPathCollisions(paths);
  if (!c.ok || c.value.length) throw new Error('发现重复路径、大小写或 Unicode 路径冲突。');
}
export const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
export function decode(bytes: Buffer) {
  if (bytes.length > 2 * 1024 * 1024 || bytes.includes(0)) throw new Error('文件超出 2 MiB 或不是纯文本。');
  const r = decodeText(bytes);
  if (!r.ok) throw new Error('需要无 BOM 的 UTF-8 和一致的换行格式。');
  return r.value;
}
export function encode(text: string, style: DecodedText) {
  const r = encodeText(text, style.lineEnding);
  if (!r.ok || text.includes('\0') || r.value.length > 2 * 1024 * 1024)
    throw new Error('合并稿编码或大小不受支持。');
  return Buffer.from(r.value);
}
export const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

/** Keep an operation tied to the selected directory even if its path is replaced. */
async function checkedRoot(root: string, expected?: string) {
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
    const canonical = await realpath(root);
    // macOS exposes /var, /tmp and /etc as aliases for /private. Other
    // redirections in a previously canonical synchronization root are unsafe.
    if (canonical !== root) {
      let systemAlias = false;
      if (process.platform === 'darwin') for (const prefix of ['/var', '/tmp', '/etc']) {
        const child = relative(prefix, root);
        if (child === '..' || child.startsWith('..' + sep) || child.startsWith(sep)) continue;
        if (join(await realpath(prefix), child) === canonical) { systemAlias = true; break; }
      }
      if (!systemAlias) throw new Error();
    }
    if (expected !== undefined && canonical !== expected) throw new Error();
    return canonical;
  } catch {
    throw new Error('同步文件夹不存在或位置已变化，请重新选择。');
  }
}

/** Check every parent before following it, including newly created directories. */
async function checkedDirectory(root: string, canonical: string, path = '', create = false) {
  await checkedRoot(root, canonical);
  let dir = canonical;
  if (path) for (const part of safePath(path).split('/')) {
    await checkedRoot(root, canonical);
    dir = join(dir, part);
    if (create) {
      try { await mkdir(dir); } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
      }
    }
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dir) !== dir)
      throw new Error('同步文件夹包含链接或已变化，请重新检查。');
  }
  await checkedRoot(root, canonical);
  return dir;
}

export async function regular(root: string, path: string) {
  let file = root;
  if ((await realpath(root)) !== root) throw new Error('本地目录已变化，请重新核验。');
  for (const part of safePath(path).split('/')) {
    file = join(file, part);
    const s = await lstat(file);
    if (s.isSymbolicLink() || (!s.isDirectory() && !s.isFile())) throw new Error('不能访问链接或特殊文件。');
  }
  if (!(await lstat(file)).isFile()) throw new Error('目标不是普通文件。');
  return file;
}
export async function readLocal(root: string, path: string) {
  const file = await regular(root, tex(path));
  if ((await lstat(file)).size > 2 * 1024 * 1024) throw new Error('文件超过 2 MiB。');
  return decode(await readFile(file));
}
export async function atomic(
  file: string,
  data: string | Buffer,
  before?: () => Promise<void>,
  mode = 0o600,
) {
  const tmp = join(dirname(file), '.overleaf-' + randomUUID() + '.tmp');
  const h = await open(tmp, 'wx', mode);
  try {
    try {
      await h.writeFile(data);
      await h.sync();
    } finally {
      await h.close();
    }
    await before?.();
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
export type Dirty = (path: string) => boolean;
export async function replace(
  root: string,
  path: string,
  expected: DecodedText,
  target: string,
  dirty: Dirty,
) {
  const file = await regular(root, tex(path)),
    bytes = encode(target, expected);
  const check = async () => {
    if ((await readLocal(root, path)).rawText !== expected.rawText || dirty(file))
      throw new Error('本地内容变化或未保存，已停止写入。');
  };
  await check();
  await atomic(file, bytes, check, (await lstat(file)).mode & 0o777);
  if (!(await readFile(file)).equals(bytes)) throw new Error('写后内容发生变化，需复核。');
}
export async function localFiles(root: string, archive = false, project = false) {
  const canonical = await checkedRoot(root);
  const matcher = createIgnoreMatcher({
    useDefaults: true,
    rules: [
      'node_modules/',
      '.vscode/',
      '.idea/',
      '.env*',
      '*.pem',
      '*.key',
      '*.p12',
      '*.pfx',
      '*.kdbx',
      '*.token',
      '*.tmp',
      '.ssh/',
      '*.synctex',
      '*.bcf',
      '*.blg',
      '*.run.xml',
    ],
  });
  if (!matcher.ok) throw new Error('排除规则无效。');
  const names: string[] = [];
  async function walk(dir: string) {
    const current = await checkedDirectory(root, canonical, dir);
    const entries = await readdir(current, { withFileTypes: true });
    await checkedDirectory(root, canonical, dir);
    for (const f of entries) {
      if (f.name.startsWith('.') || f.isSymbolicLink()) continue;
      const path = dir ? dir + '/' + f.name : f.name;
      if (project) {
        try {
          safePath(path);
        } catch {
          continue;
        }
      }
      const skip = matcher.ok && matcher.value.ignores(path, f.isDirectory());
      if (!skip || !skip.ok || skip.value) continue;
      if (f.isDirectory()) await walk(safePath(path));
      else if (f.isFile() && (archive || /\.(?:tex|bib|md|txt|cls)$/i.test(path))) names.push(safePath(path));
      if (names.length > 10000) throw new Error('文件数量超过 10000。');
    }
  }
  await walk('');
  await checkedRoot(root, canonical);
  if (!project) uniquePaths(names);
  return names.sort();
}
export async function sourceZip(root: string, names: string[]) {
  const canonical = await checkedRoot(root);
  const { zipSync } = await import('fflate');
  const files: Record<string, Uint8Array> = Object.create(null);
  let total = 0;
  for (const name of names) {
    await checkedRoot(root, canonical);
    const file = await regular(canonical, name);
    total += (await lstat(file)).size;
    if (total > 100 * 1024 * 1024) throw new Error('打包内容超过 100 MiB。');
    files[name] = await readFile(file);
    await checkedRoot(root, canonical);
  }
  await checkedRoot(root, canonical);
  return zipSync(files, { level: 5 });
}
export async function exportSources(remote: Remote, s: Snapshot, root: string) {
  const canonical = await checkedRoot(root);
  if ((await readdir(canonical)).length) throw new Error('请先选择空目录。');
  await checkedRoot(root, canonical);
  if (s.files.size > 10000) throw new Error('文件数量超过 10000。');
  let total = 0;
  for (const path of s.files.keys()) {
    const safe = safePath(path);
    await checkedRoot(root, canonical);
    const bytes = await remote.read(s, path);
    await checkedRoot(root, canonical);
    total += bytes.length;
    if (total > 300 * 1024 * 1024) throw new Error('项目超过 300 MiB，导出未完成。');
    const prefix = safe.includes('/') ? safe.slice(0, safe.lastIndexOf('/')) : '';
    const dir = await checkedDirectory(root, canonical, prefix, true);
    const file = join(dir, safe.split('/').at(-1)!);
    await checkedRoot(root, canonical);
    const h = await open(file, 'wx');
    try {
      await h.writeFile(bytes);
    } finally {
      await h.close();
    }
    await checkedDirectory(root, canonical, prefix);
    if (!(await readFile(file)).equals(bytes)) throw new Error('导出校验失败。');
  }
}

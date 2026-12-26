import { File } from 'node:buffer';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import type { LocalDirectoryHandle, LocalFileHandle, LocalHandle } from '../../src/adapters/local';

export const memoRoot = join('tests', 'fixtures', 'Memo_Template');
export const memoNames = ['main.tex', 'sample.cls', 'figure.png'];

/** Real disposable disk bytes, simulated FSA handles/permissions. NOT a browser grant. */
export function createDiskFixture() {
  const workspace = mkdtempSync(join(tmpdir(), 'sync-overleaf-qa-test-'));
  const rootPath = join(workspace, 'Memo_Template');
  mkdirSync(rootPath);
  for (const name of memoNames) copyFileSync(join(memoRoot, name), join(rootPath, name));
  const identities = new WeakMap<object, string>();
  const stats = { enumerated: 0, reads: 0, writes: 0, permissionRequests: 0 };
  const control: { permission: PermissionState; beforeRead?: () => Promise<void> } = {
    permission: 'granted',
  };
  const common = {
    async queryPermission() {
      return control.permission;
    },
    async requestPermission() {
      stats.permissionRequests++;
      return control.permission;
    },
    async isSameEntry(other: LocalHandle): Promise<boolean> {
      const own = identities.get(this);
      return own !== undefined && own === identities.get(other);
    },
  };
  function file(path: string): LocalFileHandle {
    const handle: LocalFileHandle = {
      ...common,
      name: basename(path),
      kind: 'file',
      async getFile() {
        stats.reads++;
        await control.beforeRead?.();
        const bytes = readFileSync(path),
          metadata = statSync(path);
        return new File([bytes], basename(path), {
          lastModified: metadata.mtimeMs,
        }) as unknown as globalThis.File;
      },
      async createWritable() {
        stats.writes++;
        throw new Error('QA shim is read-only');
      },
    };
    identities.set(handle, path);
    return handle;
  }
  function directory(path: string): LocalDirectoryHandle {
    const handle: LocalDirectoryHandle = {
      ...common,
      name: basename(path),
      kind: 'directory',
      async *entries() {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isFile())
            throw new Error('Only ordinary fixture entries supported');
          stats.enumerated++;
          yield [
            entry.name,
            entry.isDirectory() ? directory(join(path, entry.name)) : file(join(path, entry.name)),
          ];
        }
      },
      async getDirectoryHandle(name) {
        return directory(join(path, name));
      },
      async getFileHandle(name) {
        return file(join(path, name));
      },
      async resolve(other) {
        const identity = identities.get(other);
        if (!identity) return null;
        const suffix = relative(rootPath, identity);
        if (suffix.startsWith('..')) return null;
        return suffix ? suffix.split(sep) : [];
      },
    };
    identities.set(handle, path);
    return handle;
  }
  return { workspace, rootPath, root: directory(rootPath), stats, control };
}

import type { AccessMode, LocalDirectoryHandle, LocalFileHandle, LocalHandle } from '../../../src/adapters/local';

export class FakeFile implements LocalFileHandle {
  readonly kind = 'file' as const;
  bytes: Uint8Array;
  lastModified = 1;
  reads = 0;
  writes = 0;
  aborts = 0;
  failure: 'read' | 'write' | 'close' | undefined;
  onRead: ((file: FakeFile) => void) | undefined;
  onCreate: (() => void) | undefined;
  onClose: (() => void) | undefined;
  constructor(public name: string, text: string | Uint8Array) { this.bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text.slice(); }
  async queryPermission(_options: { mode: AccessMode }) { return 'granted' as const; }
  async requestPermission(_options: { mode: AccessMode }) { return 'granted' as const; }
  async isSameEntry(other: LocalHandle): Promise<boolean> { return other === this; }
  async getFile() {
    this.reads++;
    this.onRead?.(this);
    if (this.failure === 'read') throw new DOMException('Denied', 'NotAllowedError');
    return new File([this.bytes.slice().buffer], this.name, { lastModified: this.lastModified });
  }
  async createWritable() {
    this.onCreate?.();
    let staged: Uint8Array | undefined;
    return {
      write: async (bytes: Uint8Array) => { this.writes++; if (this.failure === 'write') throw new Error('Disk full'); staged = bytes.slice(); },
      close: async () => { if (this.failure === 'close') throw new Error('Close failed'); this.bytes = staged!; this.lastModified++; this.onClose?.(); },
      abort: async () => { this.aborts++; },
    };
  }
}

export class FakeDirectory implements LocalDirectoryHandle {
  readonly kind = 'directory' as const;
  children = new Map<string, FakeDirectory | FakeFile>();
  permission: PermissionState = 'granted';
  requests = 0;
  entryFailure = false;
  unsafe: LocalHandle | undefined;
  constructor(public name = 'project') {}
  async queryPermission(_options: { mode: AccessMode }) { return this.permission; }
  async requestPermission(_options: { mode: AccessMode }) { this.requests++; return this.permission; }
  async isSameEntry(other: LocalHandle): Promise<boolean> { return other === this; }
  async *entries(): AsyncIterableIterator<[string, FakeDirectory | FakeFile]> {
    if (this.entryFailure) throw new DOMException('Denied', 'NotAllowedError');
    yield* this.children;
  }
  async getDirectoryHandle(name: string) {
    const item = this.children.get(name);
    if (!(item instanceof FakeDirectory)) throw new DOMException('Missing directory', 'NotFoundError');
    return item;
  }
  async getFileHandle(name: string) {
    const item = this.children.get(name);
    if (!(item instanceof FakeFile)) throw new DOMException('Missing file', 'NotFoundError');
    return item;
  }
  async resolve(other: LocalHandle): Promise<string[] | null> {
    if (other === this.unsafe) return null;
    if (other === this) return [];
    for (const [name, child] of this.children) {
      if (child === other) return [name];
      if (child instanceof FakeDirectory) {
        const path = await child.resolve(other);
        if (path) return [name, ...path];
      }
    }
    return null;
  }
  file(name: string, text: string) { const file = new FakeFile(name, text); this.children.set(name, file); return file; }
  directory(name: string) { const directory = new FakeDirectory(name); this.children.set(name, directory); return directory; }
}

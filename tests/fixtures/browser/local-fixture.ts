/** Offline file handles only. Does not prove a real picker grant or permission persistence. */
export function installLocalDirectoryFixture(): void {
  const fileDefinitions = [
    ['main.tex', 'First paragraph.\nSecond paragraph.\n'],
    ['build.aux', 'generated'],
    ['figures/plot.pdf', '%PDF-test-fixture'],
    ['<img onerror=alert(1)>.txt', 'untrusted file name'],
  ] as const;
  const paths = new Map<object, string>();
  const common = { async queryPermission() { return 'granted'; }, async requestPermission() { return 'granted'; }, async isSameEntry(other: unknown) { return other === this; } };
  function directory(name: string, prefix: string): object {
    const children = new Map<string, object>();
    for (const [path, text] of fileDefinitions) {
      if (!path.startsWith(prefix)) continue;
      const remaining = path.slice(prefix.length);
      const slash = remaining.indexOf('/');
      if (slash >= 0) {
        const childName = remaining.slice(0, slash);
        if (!children.has(childName)) children.set(childName, directory(childName, prefix + childName + '/'));
      } else {
        const file = { ...common, name: remaining, kind: 'file', async getFile() { return new File([text], remaining, { lastModified: 100 }); }, async createWritable() { throw new Error('Fixture must stay read-only'); } };
        children.set(remaining, file); paths.set(file, path);
      }
    }
    const dir = { ...common, name, kind: 'directory', async *entries() { yield* children.entries(); }, async getDirectoryHandle(key: string) { const handle = children.get(key); if (!handle) throw new DOMException('Missing', 'NotFoundError'); return handle; }, async getFileHandle(key: string) { const handle = children.get(key); if (!handle) throw new DOMException('Missing', 'NotFoundError'); return handle; }, async resolve(handle: object) { const path = paths.get(handle); return path === undefined ? null : path.split('/'); } };
    paths.set(dir, prefix.replace(/\/$/, ''));
    return dir;
  }
  Object.defineProperty(globalThis, 'showDirectoryPicker', { configurable: true, value: async () => directory('paper-local', '') });
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetTab } from '../../../src/browser/assets';
import type { Page } from '../../../src/browser/protocol';

const projectId = '1'.repeat(24), fileId = '2'.repeat(24), folderId = '3'.repeat(24);
const uuid = '11111111-1111-4111-8111-111111111111';
const page: Page = { projectId, documentId: fileId, path: 'main.tex', text: '稿件',
  editorEpoch: uuid, generation: 0, blocked: '' };

function fixture(ensureActive?: () => void) {
  let hash = 'a'.repeat(64), checkHash = hash, dirty = false, lose = false;
  const calls: string[] = [];
  const tree = {
    projectId, root: '4'.repeat(24), writable: true,
    files: [{ path: 'fig/old.png', id: fileId, type: 'file' as const, hash: '', size: 3 }],
    folders: [{ path: 'fig', id: folderId }], page,
  };
  vi.stubGlobal('chrome', { scripting: { async executeScript({ world, args }: any) {
    if (world === 'MAIN') return [{ result: { ...tree, page: { ...page, generation: dirty ? 1 : 0 } } }];
    const req = args[2]; calls.push(req.action);
    switch (req.action) {
      case 'reset': return [{ result: { reset: true } }];
      case 'open': return [{ result: { id: uuid, size: 3, digest: hash } }];
      case 'read': return [{ result: { id: uuid, offset: 0, data: 'AQID', done: true } }];
      case 'close': return [{ result: { id: uuid } }];
      case 'start': return [{ result: { id: uuid } }];
      case 'chunk': return [{ result: { id: uuid } }];
      case 'check': return [{ result: { digest: checkHash } }];
      case 'commit': return [{ result: lose ? { uncertain: true } : { submitted: true } }];
      default: throw Error('unexpected operation');
    }
  } } });
  return { tab: new AssetTab({ tabId: 1 }, 'https://www.overleaf.com', projectId, ensureActive), calls, tree,
    changeDigest: () => { checkHash = 'b'.repeat(64); },
    changeEditor: () => { dirty = true; }, loseResponse: () => { lose = true; } };
}
afterEach(() => vi.unstubAllGlobals());

describe('browser project attachment preflight', () => {
  it('stops an overwrite when the original bytes changed after review', async () => {
    const f = fixture(), version = 'file:' + fileId + ':';
    expect((await f.tab.handle({ kind: 'asset-open', path: 'fig/old.png', version })).kind).toBe('asset-opened');
    expect((await f.tab.handle({ kind: 'asset-start', path: 'fig/old.png', expected: version, size: 3 })).kind).toBe('asset-started');
    await f.tab.handle({ kind: 'asset-chunk', id: uuid, offset: 0, data: 'AQID' });
    f.changeDigest();
    expect(await f.tab.handle({ kind: 'asset-commit', id: uuid })).toMatchObject({ kind: 'asset-error' });
    expect(f.calls).not.toContain('commit');
  });
  it('stops before overwriting if the open editor changed', async () => {
    const f = fixture();
    expect((await f.tab.handle({ kind: 'asset-start', path: 'fig/new.png', expected: null, size: 3 })).kind).toBe('asset-started');
    await f.tab.handle({ kind: 'asset-chunk', id: uuid, offset: 0, data: 'AQID' });
    f.changeEditor();
    expect(await f.tab.handle({ kind: 'asset-commit', id: uuid })).toMatchObject({ kind: 'asset-error' });
    expect(f.calls).not.toContain('commit');
  });
  it('rejects a destination that is already a folder', async () => {
    const f = fixture();
    expect(await f.tab.handle({ kind: 'asset-start', path: 'fig', expected: null, size: 0 })).toMatchObject({ kind: 'asset-error' });
    expect(f.calls).not.toContain('start');
  });
  it('does not replace the document currently open in the editor', async () => {
    const f = fixture();
    Object.assign(f.tree.files[0]!, { type: 'doc' });
    expect(await f.tab.handle({ kind: 'asset-open', path: 'fig/old.png', version: 'doc:' + fileId + ':' })).toMatchObject({ kind: 'asset-opened' });
    expect(await f.tab.handle({ kind: 'asset-start', path: 'fig/old.png', expected: 'doc:' + fileId + ':', size: 3 })).toMatchObject({ kind: 'asset-error' });
    expect(f.calls).not.toContain('start');
  });
  it('returns uncertainty on an ambiguous server reply without retrying', async () => {
    const f = fixture();
    await f.tab.handle({ kind: 'asset-start', path: 'fig/new.png', expected: null, size: 3 });
    await f.tab.handle({ kind: 'asset-chunk', id: uuid, offset: 0, data: 'AQID' });
    f.loseResponse();
    expect(await f.tab.handle({ kind: 'asset-commit', id: uuid })).toMatchObject({ kind: 'asset-error', uncertain: true });
    expect(f.calls.filter(c => c === 'commit')).toHaveLength(1);
  });
  it('does not dispatch a prepared upload after its browser session ends', async () => {
    let active = true;
    const f = fixture(() => { if (!active) throw Error('会话已断开'); });
    const target = { path: 'fig/new.png', expected: null, size: 3 };
    expect((await f.tab.handle({ kind: 'asset-start', ...target })).kind).toBe('asset-started');
    await f.tab.handle({ kind: 'asset-chunk', id: uuid, offset: 0, data: 'AQID' });
    active = false;
    expect(await f.tab.handle({ kind: 'asset-commit', id: uuid })).toMatchObject({ kind: 'asset-error' });
    expect(f.calls).not.toContain('commit');
    expect(f.calls).not.toContain('folder');
  });
  it('waits for each new folder and transient read errors without repeating writes', async () => {
    const f = fixture(), target = Buffer.from([1, 2, 3]);
    let treeReads = 0, checks = 0;
    const original = chrome.scripting.executeScript;
    vi.stubGlobal('chrome', { scripting: { async executeScript(args: any) {
      if (args.world === 'MAIN') {
        treeReads++;
        // Emulate delayed collaboration updates for each newly created folder.
        if (treeReads === 5) f.tree.folders.push({ path: 'fig/deep', id: '5'.repeat(24) });
        if (treeReads === 8) f.tree.folders.push({ path: 'fig/deep/nested', id: '6'.repeat(24) });
        if (treeReads === 10) throw Error('tree refresh in progress');
      } else {
        const req = args.args[2];
        if (req.action === 'folder') {
          f.calls.push('folder');
          return [{ result: { id: req.name === 'deep' ? '5'.repeat(24) : '6'.repeat(24) } }];
        }
        if (req.action === 'commit') {
          f.calls.push('commit');
          f.tree.files.push({ path: 'fig/deep/nested/new.png', id: '7'.repeat(24), type: 'file', hash: '', size: target.length });
          return [{ result: { submitted: true, digest: 'f'.repeat(64) } }];
        }
        if (req.action === 'check') {
          f.calls.push('check');
          if (++checks < 3) throw Error('file not ready');
          return [{ result: { digest: 'f'.repeat(64) } }];
        }
      }
      return original(args);
    } } });
    expect((await f.tab.handle({ kind: 'asset-start', path: 'fig/deep/nested/new.png', expected: null, size: target.length })).kind).toBe('asset-started');
    await f.tab.handle({ kind: 'asset-chunk', id: uuid, offset: 0, data: target.toString('base64') });
    expect(await f.tab.handle({ kind: 'asset-commit', id: uuid })).toMatchObject({ kind: 'ok' });
    expect(f.calls.filter(x => x === 'folder')).toHaveLength(2);
    expect(f.calls.filter(x => x === 'commit')).toHaveLength(1);
    expect(checks).toBe(3);
  });
});

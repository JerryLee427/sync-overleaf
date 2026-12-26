import { describe, expect, it } from 'vitest';
import { browserAssetRemote } from '../src/browser/asset-remote';
import { UncertainWrite } from '../src/assets/types';
import type { Link } from '../src/browser/transport';

const project = '1'.repeat(24), fileId = '2'.repeat(24);
const task = '11111111-1111-4111-8111-111111111111';
const sample = Buffer.alloc(192 * 1024 + 37);
for (let i = 0; i < sample.length; i++) sample[i] = i % 251;

function fixture() {
  const parts: Buffer[] = [];
  let lost = false, failCommit = false, position = 0;
  const kinds: string[] = [];
  const link = {
    get connected() { return !lost; }, scope: 'project',
    async request(req: any) {
      kinds.push(req.kind);
      switch (req.kind) {
        case 'asset-list': return { kind: 'asset-tree', projectId: project,
          files: [{ path: 'figures/图.png', version: 'file:' + fileId + ':', size: sample.length }], folders: ['figures'] };
        case 'asset-open': position = 0; return { kind: 'asset-opened', id: task, size: sample.length };
        case 'asset-read': {
          expect(req.offset).toBe(position);
          const bytes = sample.subarray(position, position + 192 * 1024);
          position += bytes.length;
          return { kind: 'asset-data', id: task, offset: req.offset, data: bytes.toString('base64'), done: position === sample.length };
        }
        case 'asset-start': return { kind: 'asset-started', id: task };
        case 'asset-chunk': parts.push(Buffer.from(req.data, 'base64')); return { kind: 'ok' };
        case 'asset-commit': if (failCommit) { lost = true; throw Error('socket closed'); } return { kind: 'ok' };
        case 'asset-close': return { kind: 'ok' };
        default: throw Error('unexpected request');
      }
    },
  } as unknown as Link;
  return { link, kinds, parts, failNextCommit: () => { failCommit = true; } };
}

describe('browser attachment transfer', () => {
  it('keeps raw bytes across bounded chunks in both directions', async () => {
    const f = fixture(), remote = browserAssetRemote(f.link, project), listing = await remote.list();
    expect(listing.folders).toEqual(['figures']);
    expect(await remote.read(listing.files[0]!.path, listing.files[0]!.version)).toEqual(sample);
    await remote.write('figures/新.pdf', sample, null);
    expect(f.parts.map(p => p.length)).toEqual([192 * 1024, 37]);
    expect(Buffer.concat(f.parts)).toEqual(sample);
    expect(f.kinds.filter(x => x === 'asset-commit')).toHaveLength(1);
  });
  it('marks a lost response after dispatch uncertain and does not submit again', async () => {
    const f = fixture(), remote = browserAssetRemote(f.link, project);
    f.failNextCommit();
    await expect(remote.write('a.png', sample, null)).rejects.toBeInstanceOf(UncertainWrite);
    expect(f.kinds.filter(x => x === 'asset-commit')).toHaveLength(1);
  });
  it('rejects single-file sessions and unsafe destinations', async () => {
    const f = fixture();
    expect(() => browserAssetRemote({ ...f.link, connected: true, scope: 'single' } as Link, project)).toThrow();
    const remote = browserAssetRemote(f.link, project);
    await expect(remote.write('../outside.pdf', sample, null)).rejects.toThrow();
    expect(f.kinds).toHaveLength(0);
  });
});

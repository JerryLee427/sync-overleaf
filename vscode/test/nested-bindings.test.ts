import { describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertNoNestedPairConflicts, type BindingInfo } from '../src/bindings';
import { CLOUD } from '../../src/browser/protocol';
import { BindingGuard } from '../src/browser/transfer';
import { ConfigStore } from '../src/browser/mappings';

vi.mock('vscode', () => ({ window: { showWarningMessage: async () => undefined } }));

const parent = '/tmp/example-research';
const child = parent + '/manuscript';
const own = { kind: 'git' as const, site: CLOUD, projectId: '1'.repeat(24) };
const record = (overrides: Partial<BindingInfo> = {}): BindingInfo => ({
  kind: 'browser',
  site: CLOUD,
  projectId: '2'.repeat(24),
  root: parent,
  mode: 'preview',
  paused: false,
  pending: false,
  pairs: [{ local: 'manuscript/main.tex', path: 'main.tex' }],
  excluded: [],
  revision: 'a'.repeat(64),
  ...overrides,
});

test('browser save rolls back a new conflicting pair and retains the existing one', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'nested-pair-test-')));
  try {
    const child = join(workspace, 'manuscript'), home = join(workspace, 'storage');
    await mkdir(child);
    const a = 'a'.repeat(24), b = 'b'.repeat(24), d = 'd'.repeat(24);
    const previous = new ConfigStore(home, workspace, a, CLOUD);
    await previous.save(undefined, [{ local: 'manuscript/main.tex', path: 'main.tex', documentId: d }], [], 'preview');
    const next = new ConfigStore(home, child, b, CLOUD);
    const guard = new BindingGuard(home, child, () => true, true);
    const conflicts = await guard.prepare(CLOUD, b);
    expect(conflicts).toEqual([]);
    await expect(guard.finalize(CLOUD, b, conflicts!, () =>
      next.save(undefined, [{ local: 'main.tex', path: 'main.tex', documentId: d }], [], 'preview'),
      (saved) => next.restore(saved, undefined))).rejects.toThrow('另一个项目配对');
    expect(await next.load()).toBeUndefined();
    expect((await previous.load())?.pairs[0]?.local).toBe('manuscript/main.tex');
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

describe('nested sync roots', () => {
  test('recognizes the same local document from parent and child roots', () => {
    expect(() => assertNoNestedPairConflicts([record()], child, [{ local: 'main.tex' }], own))
      .toThrow('另一个项目配对');
    expect(() => assertNoNestedPairConflicts(
      [record({ root: child, pairs: [{ local: 'main.tex', path: 'main.tex' }] })],
      parent, [{ local: 'manuscript/main.tex' }], own,
    )).toThrow('另一个项目配对');
  });
  test('preserves independent pairs and sibling workspaces', () => {
    expect(() => assertNoNestedPairConflicts([record()], child, [{ local: 'other.tex' }], own)).not.toThrow();
    expect(() => assertNoNestedPairConflicts([record({ root: parent + '-sibling' })],
      child, [{ local: 'main.tex' }], own)).not.toThrow();
    expect(() => assertNoNestedPairConflicts([record({ root: parent + '/other' })],
      child, [{ local: 'main.tex' }], own)).not.toThrow();
  });
  test('allows the current project to move and ignores paused or shelved pairs', () => {
    expect(() => assertNoNestedPairConflicts(
      [record({ kind: 'git', site: CLOUD, projectId: own.projectId })], child, [{ local: 'main.tex' }], own,
    )).not.toThrow();
    expect(() => assertNoNestedPairConflicts(
      [record({ kind: 'git', paused: true })], child, [{ local: 'main.tex' }], own,
    )).not.toThrow();
    expect(() => assertNoNestedPairConflicts(
      [record({ kind: 'git', paused: true, pending: true })], child, [{ local: 'main.tex' }], own,
    )).toThrow('另一个项目配对');
    expect(() => assertNoNestedPairConflicts(
      [record({ pairs: [{ local: 'manuscript/main.tex', path: 'main.tex', shelved: true }] })],
      child, [{ local: 'main.tex' }], own,
    )).not.toThrow();
  });
});

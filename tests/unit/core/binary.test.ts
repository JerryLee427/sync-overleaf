import { describe, expect, it } from 'vitest';
import { chooseBinaryVersion } from '../../../src/core';
import type { BinaryChoiceInput } from '../../../src/core';
import type { Result } from '../../../src/shared/contracts';
const bytes = (...units: number[]) => new Uint8Array(units);
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(result.error.message); return result.value; }
const changed = { base: bytes(0), local: bytes(1), remote: bytes(2) };

describe('binary complete-version decisions', () => {
  it.each([
    [[], [], [], 'unchanged'], [[0], [0], [0], 'unchanged'],
    [[0], [1], [0], 'adopt-local'], [[0], [0], [2], 'adopt-remote'],
    [[0], [1], [1], 'converged'], [[0], [], [0], 'adopt-local'],
    [[0], [1], [2], 'ask'],
  ])('decides byte snapshots %j %j %j', (b, l, r, action) => {
    const result = value(chooseBinaryVersion({ base: bytes(...b as number[]), local: bytes(...l as number[]), remote: bytes(...r as number[]) }));
    expect(result.action).toBe(action);
    if (action === 'ask') expect(result).toMatchObject({ source: null, writeLocal: false, writeRemote: false });
  });
  it('does not mutate inputs or use mtime fields supplied by callers', () => {
    const input = { ...changed, localMtime: 999999, remoteMtime: 1 };
    expect(value(chooseBinaryVersion(input)).action).toBe('ask');
    expect(input.local).toEqual(bytes(1));
  });
  it.each(['local', 'remote'] as const)('honors explicit %s fallback', (fallback) => {
    expect(value(chooseBinaryVersion({ ...changed, fallback }))).toMatchObject({ source: fallback, reason: 'configured-fallback' });
  });
  it('uses explicitly verified cross-end order', () => {
    expect(value(chooseBinaryVersion({ ...changed, ordering: { kind: 'verified-edit-order', newer: 'remote', evidence: 'caller-verified cross-end causal ordering' } })).source).toBe('remote');
    expect(value(chooseBinaryVersion({ ...changed, ordering: { kind: 'verified-edit-order', newer: 'remote', evidence: '' } })).action).toBe('ask');
  });
  const observation: BinaryChoiceInput['ordering'] = { kind: 'continuous-observation', continuityVerified: true,
    local: { epoch: 'e', sequence: 4, batch: 'a' }, remote: { epoch: 'e', sequence: 3, batch: 'b' } };
  it('discovery order requires explicit opt-in', () => {
    expect(value(chooseBinaryVersion({ ...changed, ordering: observation })).action).toBe('ask');
    expect(value(chooseBinaryVersion({ ...changed, ordering: observation, preferLatestObserved: true }))).toMatchObject({ source: 'local', reason: 'observed-order' });
  });
  it.each(['same-batch', 'different-epoch', 'broken-continuity', 'equal-sequence', 'invalid-sequence'])('cannot order %s observations', (scenario) => {
    if (!observation || observation.kind !== 'continuous-observation') throw new Error('fixture');
    const ordering = { ...observation, local: { ...observation.local }, remote: { ...observation.remote } };
    if (scenario === 'same-batch') ordering.remote.batch = ordering.local.batch;
    if (scenario === 'different-epoch') ordering.remote.epoch = 'other';
    if (scenario === 'broken-continuity') ordering.continuityVerified = false;
    if (scenario === 'equal-sequence') ordering.remote.sequence = ordering.local.sequence;
    if (scenario === 'invalid-sequence') ordering.local.sequence = NaN;
    expect(value(chooseBinaryVersion({ ...changed, ordering, preferLatestObserved: true })).action).toBe('ask');
  });
  it('requires readable snapshots; missing files are not empty byte snapshots', () => {
    expect(chooseBinaryVersion({ ...changed, local: null as unknown as Uint8Array }).ok).toBe(false);
  });
});

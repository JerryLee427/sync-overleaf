import { describe, expect, test } from 'vitest';
import { bufferedOpsEvidence, bufferedOpsSafe, historyEvidence, historySafe, projectIdentitySafe, reviewContextEvidence } from '../../../src/browser/checks';

describe('OT identity evidence', () => {
  test.each([
    [{}, null, false],
    [{ isHistoryOT: () => false }, false, false],
    [{ isHistoryOT: () => true }, true, false],
    [{ shareDoc: { otType: 'sharejs-text-ot' } }, false, false],
    [{ doc: { _doc: { otType: 'sharejs-text-ot' } } }, false, false],
    [{ doc: { _doc: { otType: 'history-ot' } } }, true, false],
    [{ isHistoryOT: () => false, shareDoc: { otType: 'history-ot' } }, true, true],
    [{ isHistoryOT: () => true, shareDoc: { otType: 'sharejs-text-ot' } }, true, true],
    [{ shareDoc: { otType: 'new-unknown-ot' } }, null, true],
    [{ isHistoryOT: () => 'false' }, null, true],
    [{ isHistoryOT: () => { throw Error(); } }, null, true],
    [{ get shareDoc() { throw Error(); } }, null, true],
  ])('classifies known, absent and inconsistent evidence', (model, history, conflict) => {
    expect(historyEvidence(model)).toEqual({ history, conflict });
  });

  test('official site requires known safe type; older third-party models retain existing guard', () => {
    expect(historySafe({ history: false, conflict: false }, true)).toBe(true);
    expect(historySafe({ history: true, conflict: false }, true)).toBe(false);
    expect(historySafe({ history: null, conflict: false }, true)).toBe(false);
    expect(historySafe({ history: null, conflict: false }, false)).toBe(true);
    expect(historySafe({ history: true, conflict: false }, false)).toBe(false);
    expect(historySafe({ history: false, conflict: true }, false)).toBe(false);
  });
});

describe('project identity evidence', () => {
  test('official site requires at least one confirmed project identifier', () => {
    expect(projectIdentitySafe(null, null, true)).toBe(false);
    expect(projectIdentitySafe(true, null, true)).toBe(true);
    expect(projectIdentitySafe(null, true, true)).toBe(true);
    expect(projectIdentitySafe(true, false, true)).toBe(false);
  });
  test('legacy sites preserve unknown evidence but reject contradictions', () => {
    expect(projectIdentitySafe(null, null, false)).toBe(true);
    expect(projectIdentitySafe(false, null, false)).toBe(false);
    expect(projectIdentitySafe(true, false, false)).toBe(false);
  });
});

describe('collaboration buffered operations', () => {
  test('accepts only explicit false on the official site', () => {
    expect(bufferedOpsEvidence({hasBufferedOps: () => false})).toBe(false);
    expect(bufferedOpsEvidence({hasBufferedOps: () => true})).toBe(true);
    expect(bufferedOpsEvidence({})).toBeNull();
    expect(bufferedOpsEvidence({hasBufferedOps: () => undefined})).toBe(true);
    expect(bufferedOpsEvidence({hasBufferedOps: () => { throw Error(); }})).toBe(true);
    expect(bufferedOpsSafe(false, true)).toBe(true);
    expect(bufferedOpsSafe(null, true)).toBe(false);
    expect(bufferedOpsSafe(true, true)).toBe(false);
    expect(bufferedOpsSafe(null, false)).toBe(true);
    expect(bufferedOpsSafe(true, false)).toBe(false);
  });
});

describe('live review state', () => {
  const editor = (trackChanges: boolean, wantTrackChanges: boolean) => ({
    trackChanges,
    wantTrackChanges,
    setTrackChanges() {},
    setWantTrackChanges() {},
  });
  test('ignores a nearer user capability and reads both values from editor properties', () => {
    const features = { trackChanges: true };
    expect(reviewContextEvidence([features, editor(false, false)], true)).toEqual({
      trackChanges: false, wantTrackChanges: false, verified: true, conflict: false,
    });
  });
  test('preserves an active or transitioning tracked-edit state', () => {
    expect(reviewContextEvidence([{ trackChanges: false }, editor(true, false)], true).trackChanges).toBe(true);
    expect(reviewContextEvidence([editor(false, true)], true).wantTrackChanges).toBe(true);
    expect(reviewContextEvidence([editor(true, true)], true).trackChanges).toBe(true);
  });
  test('a lone feature or unverified editor pair is not enough for the official site', () => {
    expect(reviewContextEvidence([{ trackChanges: true }], true)).toEqual({
      trackChanges: null, wantTrackChanges: null, verified: false, conflict: false,
    });
    expect(reviewContextEvidence([{ trackChanges: false, wantTrackChanges: false }], true).trackChanges).toBeNull();
  });
  test('legacy third-party fallback requires both booleans from one provider', () => {
    expect(reviewContextEvidence([{ trackChanges: false, wantTrackChanges: false }], false)).toEqual({
      trackChanges: false, wantTrackChanges: false, verified: false, conflict: false,
    });
    expect(reviewContextEvidence([{ trackChanges: false }, { wantTrackChanges: false }], false).trackChanges).toBeNull();
  });
  test('rejects contradictory or incomplete verified providers', () => {
    expect(reviewContextEvidence([editor(false, false), editor(true, false)], true).conflict).toBe(true);
    expect(reviewContextEvidence([{trackChanges:false,wantTrackChanges:false,setTrackChanges() {}}], true).conflict).toBe(true);
    expect(reviewContextEvidence([{get setTrackChanges() { throw Error(); }}], true).conflict).toBe(true);
  });
  test('legacy third-party intent setter requires a unique, known and inactive review provider', () => {
    const legacy = () => ({ trackChanges: false, wantTrackChanges: false, setWantTrackChanges() {} });
    const safe = { trackChanges: false, wantTrackChanges: false, verified: false, conflict: false };
    expect(reviewContextEvidence([{}, legacy()], false)).toEqual(safe);
    expect(reviewContextEvidence([legacy()], true).conflict).toBe(true);
    for (const values of [
      [legacy(), legacy()],
      [legacy(), { trackChanges: true }],
      [legacy(), { wantTrackChanges: true }],
      [legacy(), { setWantTrackChanges() {} }],
      [legacy(), { setTrackChanges() {} }],
      [legacy(), { trackChanges: undefined }],
      [legacy(), { get trackChanges() { throw Error('unknown'); } }],
      [{ ...legacy(), trackChanges: true }],
      [{ ...legacy(), wantTrackChanges: true }],
      [{ ...legacy(), setTrackChanges: undefined }],
      [{ ...legacy(), setWantTrackChanges: undefined }],
      [{ trackChanges: false, wantTrackChanges: false, setTrackChanges() {} }],
    ]) {
      expect(reviewContextEvidence(values, false)).not.toEqual(safe);
    }
  });
});

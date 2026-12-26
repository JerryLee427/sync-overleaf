import { diff3Merge, diffIndices } from 'node-diff3';
import type { Result } from '../shared/contracts';
import { failure, success } from './result';
import { tokenizeLines, validateLogicalText } from './text';

export interface ReconcileTextInput { base: string; local: string; remote: string }
export interface TextReconciliation {
  action: 'unchanged' | 'local-to-remote' | 'remote-to-local' | 'converged' | 'merged';
  target: string;
  writeLocal: boolean;
  writeRemote: boolean;
  /** This is only a plan. Callers must recheck targets and confirm writes before committing a baseline. */
  requiresVerification: boolean;
}
interface Hunk { from: number; to: number; insert: string[] }
const equal = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((token, i) => token === b[i]);
const hunks = (base: string[], next: string[]): Hunk[] => diffIndices(base, next).map((region) => ({
  from: region.buffer1[0], to: region.buffer1[0] + region.buffer1[1], insert: region.buffer2Content,
}));
const identical = (a: Hunk, b: Hunk) => a.from === b.from && a.to === b.to && equal(a.insert, b.insert);

function overlap(a: Hunk, b: Hunk): boolean {
  if (a.from === a.to) return a.from >= b.from && a.from <= b.to;
  if (b.from === b.to) return b.from >= a.from && b.from <= a.to;
  return a.from < b.to && b.from < a.to;
}

/** Full old fragment plus 3..10 context tokens, with explicit start/end anchors. */
function uniquelyAnchored(base: string[], hunk: Hunk): boolean {
  for (let radius = 3; radius <= 10; radius++) {
    const start = Math.max(0, hunk.from - radius);
    const end = Math.min(base.length, hunk.to + radius);
    const window = base.slice(start, end);
    let count = 0;
    for (let candidate = 0; candidate <= base.length - window.length; candidate++) {
      if (start === 0 && candidate !== 0) continue;
      if (end === base.length && candidate + window.length !== base.length) continue;
      if (window.every((line, index) => base[candidate + index] === line)) {
        if (++count > 1) break;
      }
    }
    if (count === 1) return true;
  }
  return false;
}

function possibleMove(base: string[], changes: Hunk[]): boolean {
  return changes.some((removed, i) => {
    if (removed.from === removed.to) return false;
    const old = base.slice(removed.from, removed.to);
    return changes.some((added, j) => i !== j && added.insert.length >= old.length &&
      added.insert.some((_, offset) => equal(old, added.insert.slice(offset, offset + old.length))));
  });
}

export function reconcileText(input: ReconcileTextInput): Result<TextReconciliation> {
  for (const text of [input.base, input.local, input.remote]) {
    const valid = validateLogicalText(text);
    if (!valid.ok) return valid;
  }
  const { base, local, remote } = input;
  const plan = (action: TextReconciliation['action'], target: string): Result<TextReconciliation> => success({
    action, target, writeLocal: local !== target, writeRemote: remote !== target,
    requiresVerification: target !== base || local !== target || remote !== target,
  });
  if (local === remote) return plan(local === base ? 'unchanged' : 'converged', local);
  if (remote === base) return plan('local-to-remote', local);
  if (local === base) return plan('remote-to-local', remote);

  const b = tokenizeLines(base), l = tokenizeLines(local), r = tokenizeLines(remote);
  const left = hunks(b, l), right = hunks(b, r);
  for (const a of left) for (const c of right) {
    if (identical(a, c)) continue;
    if (a.from === a.to && c.from === c.to && a.from === c.from) {
      return failure('TEXT_CONFLICT_SAME_ANCHOR', `Different insertions share baseline line boundary ${a.from}.`);
    }
    if (overlap(a, c)) return failure('TEXT_CONFLICT_OVERLAP', 'Both versions alter an overlapping baseline line block or insertion boundary.');
  }
  for (const [side, changes] of [['local', left], ['remote', right]] as const) {
    for (const hunk of changes) {
      if (!uniquelyAnchored(b, hunk)) {
        return failure('TEXT_CONFLICT_REPEATED_CONTEXT', `${side} change cannot be uniquely anchored with up to ten context lines.`);
      }
    }
    if (possibleMove(b, changes)) return failure('TEXT_CONFLICT_POSSIBLE_MOVE', `${side} contains a delete/insert combination that may move a block.`);
  }
  const regions = diff3Merge(l, b, r, { excludeFalseConflicts: true });
  if (regions.some((region) => region.conflict !== undefined)) {
    return failure('TEXT_CONFLICT_DIFF3', 'Line-level three-way merge is uncertain; manual resolution is required.');
  }
  const merged = regions.flatMap((region) => region.ok ?? []).join('');
  return plan('merged', merged);
}

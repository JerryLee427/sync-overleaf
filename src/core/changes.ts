import { diffArrays } from 'diff';
import type { Result, TextChange } from '../shared/contracts';
import { failure, success } from './result';
import { tokenizeLines, validateLogicalText } from './text';

/** Diff line tokens, trim equal Unicode code points within each changed block. */
export function buildTextChanges(
  before: string, after: string, budget?: { timeout: number; maxEditLength: number },
): Result<TextChange[]> {
  for (const text of [before, after]) {
    const valid = validateLogicalText(text);
    if (!valid.ok) return valid;
  }
  const left = tokenizeLines(before), right = tokenizeLines(after);
  const parts = budget ? diffArrays(left, right, budget) : diffArrays(left, right);
  if (!parts) return failure('DIFF_LIMIT', 'Too many changes for a local edit');
  const changes: TextChange[] = [];
  let offset = 0;
  let pending: { start: number; removed: string; inserted: string } | undefined;
  const flush = () => {
    if (!pending) return;
    const old = Array.from(pending.removed), next = Array.from(pending.inserted);
    let prefix = 0;
    while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
    let suffix = 0;
    while (suffix < old.length - prefix && suffix < next.length - prefix &&
           old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
    const deleted = old.slice(prefix, old.length - suffix).join('');
    const insert = next.slice(prefix, next.length - suffix).join('');
    const from = pending.start + old.slice(0, prefix).join('').length;
    if (deleted || insert) changes.push({ from, to: from + deleted.length, insert, expectedDeleted: deleted });
    pending = undefined;
  };
  for (const part of parts) {
    const text = part.value.join('');
    if (!part.added && !part.removed) {
      flush();
      offset += text.length;
    } else {
      pending ??= { start: offset, removed: '', inserted: '' };
      if (part.removed) { pending.removed += text; offset += text.length; }
      if (part.added) pending.inserted += text;
    }
  }
  flush();
  return success(changes);
}

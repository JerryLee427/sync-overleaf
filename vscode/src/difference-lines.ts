import { diffArrays } from 'diff';
import { tokenizeLines } from '../../src/core/text';

/** Count physical lines in changed ranges. A replacement counts once per paired line. */
export function differenceLines(local: string, remote: string): number | null {
  if (local === remote) return 0;
  if (local.length + remote.length > 512_000) return null;
  const left = tokenizeLines(local), right = tokenizeLines(remote);
  if (left.length + right.length > 24_000) return null;
  const changes = diffArrays(left, right, { timeout: 40, maxEditLength: 2_000 });
  if (!changes) return null;
  let total = 0, removed = 0, added = 0;
  const flush = () => { total += Math.max(removed, added); removed = added = 0; };
  for (const chunk of changes) {
    if (chunk.removed) removed += chunk.value.length;
    else if (chunk.added) added += chunk.value.length;
    else flush();
  }
  flush();
  return total;
}

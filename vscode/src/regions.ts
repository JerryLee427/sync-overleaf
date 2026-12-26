import { diffComm } from 'node-diff3';
import { tokenizeLines } from '../../src/core/text';
import type { Review } from './engine';

export interface Part {
  local: string;
  remote: string;
  base: string;
  value: string;
  open: boolean;
  backup?: string;
  origin?: 'local' | 'remote' | 'backup' | 'both' | 'custom';
}

/** Keep source lines in order. Missing lines are empty selections, not blank lines. */
export function parts(r: Review): Part[] {
  // Restoration aligns the saved candidate to both current sides. Every
  // source keeps its own order, including insertions and missing lines.
  if (r.target !== undefined) {
    const local = tokenizeLines(r.local), remote = tokenizeLines(r.remote), backup = tokenizeLines(r.target);
    function align(other: string[]) {
      const rows = Array<string>(local.length).fill('');
      const inserts: string[][] = Array.from({ length: local.length + 1 }, () => []);
      let at = 0;
      for (const d of diffComm(local, other)) {
        if (d.common) {
          for (const line of d.common) rows[at++] = line;
        } else {
          const common = Math.min(d.buffer1.length, d.buffer2.length);
          for (let i = 0; i < common; i++) rows[at++] = d.buffer2[i]!;
          at += d.buffer1.length - common;
          inserts[at]!.push(...d.buffer2.slice(common));
        }
      }
      return { rows, inserts };
    }
    const a = align(remote), c = align(backup), out: Part[] = [];
    const push = (l: string, h: string, b: string) => {
      const changed = l !== h || l !== b;
      const last = out[out.length - 1];
      if (!changed && last && !last.open && last.local === last.remote && last.local === last.backup) {
        last.local += l; last.remote += h; last.backup += b; last.value += b;
      } else out.push({ local: l, remote: h, backup: b, base: '', value: b, open: false, origin: 'backup' });
    };
    for (let i = 0; i <= local.length; i++) {
      const count = Math.max(a.inserts[i]!.length, c.inserts[i]!.length);
      for (let j = 0; j < count; j++) push('', a.inserts[i]![j] ?? '', c.inserts[i]![j] ?? '');
      if (i < local.length) push(local[i]!, a.rows[i]!, c.rows[i]!);
    }
    return out.length ? out : [{local: '', remote: '', backup: '', base: '', value: '', open: false}];
  }
  const a = tokenizeLines(r.local), b = tokenizeLines(r.remote);
  const output: Part[] = [];
  for (const d of diffComm(a, b)) {
    if (d.common) {
      const text = d.common.join('');
      output.push({ local: text, remote: text, base: '', value: text, open: false });
      continue;
    }
    const count = Math.max(d.buffer1.length, d.buffer2.length);
    // Keep very large replacements manageable; the range controls can split
    // these further without discarding either source.
    const step = Math.max(1, Math.ceil(count / 4000));
    for (let i = 0; i < count; i += step) {
      const local = d.buffer1.slice(i, i + step).join('');
      const remote = d.buffer2.slice(i, i + step).join('');
      output.push({ local, remote, base: '', value: local, open: true });
    }
  }
  return output.length ? output : [{ local: '', remote: '', base: '', value: '', open: false }];
}

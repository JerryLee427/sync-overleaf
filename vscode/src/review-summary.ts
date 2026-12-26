import { lines } from './locations';
import type { Part } from './regions';

/** Count only reviewed differences, including explicit removal of an unmatched line. */
export function reviewSummary(blocks: Part[], restoring: boolean): string {
  let local = 0, remote = 0, backup = 0, custom = 0, removed = 0;
  for (const b of blocks) {
    if (b.local === b.remote && (b.backup === undefined || b.backup === b.local)) continue;
    let origin = b.origin ?? (b.backup !== undefined && b.value === b.backup ? 'backup' :
      b.value === b.local ? 'local' : b.value === b.remote ? 'remote' : 'custom');
    if (origin === 'both') {
      const join = (a: string, c: string) => a && c && !a.endsWith('\n') ? a + '\n' + c : a + c;
      if (b.value !== join(b.local, b.remote) && b.value !== join(b.remote, b.local)) origin = 'custom';
    } else if (origin !== 'custom' && b.value !== (b[origin] ?? '')) origin = 'custom';
    if (origin === 'custom') { custom++; continue; }
    if (origin === 'both') {
      local += lines(b.local).length; remote += lines(b.remote).length;
      if (!b.value) removed++;
      continue;
    }
    const text = b[origin] ?? '';
    if (!text) { removed++; continue; }
    if (origin === 'local') local += lines(text).length;
    else if (origin === 'remote') remote += lines(text).length;
    else backup += lines(text).length;
  }
  return '差异选择：本地 ' + local + ' 行 · 网页 ' + remote + ' 行' +
    (restoring ? ' · 备份 ' + backup + ' 行' : '') + ' · 手动编辑 ' + custom + ' 处 · 删除 ' + removed + ' 处';
}

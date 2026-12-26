import { expect, test } from 'vitest';
import { reviewSummary } from '../src/review-summary';
import type { Part } from '../src/regions';
const block = (local: string, remote: string, value: string, origin: Part['origin'], backup?: string): Part =>
  ({ local, remote, value, origin, backup, base: '', open: false });
test('confirmation counts differing sources, explicit removal and manual edits', () => {
  const rows: Part[] = [
    block('same\n', 'same\n', 'same\n', undefined),
    block('local\n', 'remote\n', 'local\n', 'local'),
    block('local 2\n', 'remote 2\n', 'remote 2\n', 'remote'),
    block('remove\n', '', '', 'remote'),
    block('left\n', 'right\n', 'edited\n', 'custom'),
    block('first\n', 'second\n', 'first\nsecond\n', 'both'),
  ];
  expect(reviewSummary(rows, false)).toBe('差异选择：本地 2 行 · 网页 2 行 · 手动编辑 1 处 · 删除 1 处');
});
test('restoration reports selected backup lines independently', () => {
  const rows = [block('left\n', 'right\n', 'saved\n', 'backup', 'saved\n')];
  expect(reviewSummary(rows, true)).toBe('差异选择：本地 0 行 · 网页 0 行 · 备份 1 行 · 手动编辑 0 处 · 删除 0 处');
});

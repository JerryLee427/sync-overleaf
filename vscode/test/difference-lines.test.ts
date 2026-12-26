import { expect, test } from 'vitest';
import { differenceLines } from '../src/difference-lines';

test.each([
  ['same\n', 'same\n', 0],
  ['', 'added\n', 1],
  ['deleted\n', '', 1],
  ['old\n', 'new\n', 1],
  ['a\nb\n', 'x\ny\n', 2],
  ['a\nb\nc\n', 'a\nx\ny\nc\n', 2],
  ['a\ncommon\nb\n', 'x\ncommon\ny\n', 2],
  ['end', 'end\n', 1],
])('counts added, removed and replacement physical lines', (local, remote, expected) => {
  expect(differenceLines(local, remote)).toBe(expected);
});

test('large unchanged files still return zero and too-large changes are left uncounted', () => {
  const long = 'x'.repeat(256_001);
  expect(differenceLines(long, long)).toBe(0);
  expect(differenceLines(long, 'y'.repeat(256_001))).toBeNull();
  expect(differenceLines('a\n'.repeat(12_001), 'b\n'.repeat(12_001))).toBeNull();
});

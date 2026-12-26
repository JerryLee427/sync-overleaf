import { describe, expect, it } from 'vitest';
import { buildTextChanges, decodeText, encodeText } from '../../../src/core';
import type { Result, TextChange } from '../../../src/shared/contracts';
const bytes = (text: string) => new TextEncoder().encode(text);
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(result.error.message); return result.value; }
function apply(before: string, changes: TextChange[]) {
  let position = 0, output = '';
  for (const change of changes) {
    expect(change.from).toBeGreaterThanOrEqual(position);
    expect(before.slice(change.from, change.to)).toBe(change.expectedDeleted);
    output += before.slice(position, change.from) + change.insert;
    position = change.to;
  }
  return output + before.slice(position);
}

describe('strict UTF-8 and lossless logical serialization', () => {
  it.each(['', 'a', '\n', '\n\n', 'a\n\n', '空白  \t😀\nlast', '\ufffd'])('round trips %j', (text) => {
    const decoded = value(decodeText(bytes(text), 'utf8-lf'));
    expect(decoded.text).toBe(text);
    expect(value(encodeText(decoded.text, decoded.lineEnding))).toEqual(bytes(text));
  });
  it('normalizes CRLF and preserves style, EOF and byte-exact comparison', () => {
    const raw = '😀\r\n\r\nlast';
    const decoded = value(decodeText(bytes(raw), 'utf8-lf'));
    expect(decoded.text).toBe('😀\n\nlast');
    expect(decoded.comparisonText).toBe(decoded.text);
    expect(decoded.lineEnding).toBe('crlf');
    expect(value(encodeText(decoded.text, decoded.lineEnding))).toEqual(bytes(raw));
    expect(value(decodeText(bytes(raw), 'byte-exact')).comparisonText).toBe(raw);
    expect(value(decodeText(bytes(raw), 'byte-exact')).text).toBe(decoded.text);
  });
  it.each([[0xc0, 0xaf], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xff], [0x80]])('rejects invalid UTF-8 bytes %j', (...units) => {
    expect(decodeText(new Uint8Array(units)).ok).toBe(false);
  });
  it.each(['a\rb', 'a\r\nb\n', '\ufeffa'])('rejects unsupported bytes %j', (raw) => {
    expect(decodeText(bytes(raw)).ok).toBe(false);
    expect(decodeText(bytes(raw), 'byte-exact').ok).toBe(false);
  });
  it('rejects UTF-16 BOM and lossy serialization', () => {
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x61, 0])).ok).toBe(false);
    expect(encodeText('\ud800', 'lf').ok).toBe(false);
    expect(encodeText('\udc00', 'crlf').ok).toBe(false);
    expect(encodeText('a\r\n', 'crlf').ok).toBe(false);
  });
});

describe('snapshot-relative UTF-16 ChangeSpecs', () => {
  it.each([
    ['', ''], ['', '😀\n'], ['abc', ''], ['a', 'a\n'], ['a\n', 'a'],
    ['same\n\n', 'same\n\n'], ['😀abc\nkeep\nend😀', '😀aXc\nkeep\nend😁'],
    ['head\nbody\ntail', 'new\nhead\nbody\nTAIL'], ['\n\n', '\nX\n'],
  ])('reconstructs %j -> %j with checked, non-overlapping ranges', (before, after) => {
    const changes = value(buildTextChanges(before, after));
    expect(apply(before, changes)).toBe(after);
  });
  it('does not split surrogate pairs or replace equal prefixes', () => {
    expect(value(buildTextChanges('😀abc', '😀aXc'))).toEqual([{ from: 3, to: 4, insert: 'X', expectedDeleted: 'b' }]);
    expect(value(buildTextChanges('a😀z', 'a😁z'))).toEqual([{ from: 1, to: 3, insert: '😁', expectedDeleted: '😀' }]);
  });
  it('uses original coordinates for multiple separated edits after a prefix insertion', () => {
    const before = 'head\nkeep\nbody😀\nkeep2\ntail';
    const after = 'new\nhead\nkeep\nBODY😀\nkeep2\nTAIL';
    const changes = value(buildTextChanges(before, after));
    expect(changes.length).toBe(3);
    expect(changes[0]?.from).toBe(0);
    expect(changes[1]?.from).toBe(before.indexOf('body'));
    expect(changes[2]?.from).toBe(before.indexOf('tail'));
    expect(apply(before, changes)).toBe(after);
  });
  it('rejects non-logical and malformed Unicode inputs', () => {
    expect(buildTextChanges('a\r\n', 'a\n').ok).toBe(false);
    expect(buildTextChanges('', '\ud800').ok).toBe(false);
  });
});

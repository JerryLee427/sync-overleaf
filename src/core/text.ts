import type { ContentPolicy, LineEnding, Result } from '../shared/contracts';
import { failure, success } from './result';

export interface DecodedText {
  /** LF logical text, for merging and editor transactions in either policy. */
  text: string;
  /** Raw UTF-8 decoded text, for byte-exact policy comparison; never an editor snapshot. */
  rawText: string;
  comparisonText: string;
  /** No-newline files use LF as the serialization default. */
  lineEnding: LineEnding;
  policy: ContentPolicy;
}

export function isWellFormedText(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

export function validateLogicalText(text: string): Result<string> {
  if (typeof text !== 'string' || !isWellFormedText(text)) return failure('INVALID_UNICODE', 'Text contains an unpaired UTF-16 surrogate.');
  if (text.startsWith('\ufeff')) return failure('UNSUPPORTED_BOM', 'V1 does not support a leading BOM.');
  if (text.includes('\r')) return failure('NON_LOGICAL_TEXT', 'Expected LF logical text; decode and validate source bytes first.');
  return success(text);
}

export function decodeText(bytes: Uint8Array, policy: ContentPolicy = 'utf8-lf'): Result<DecodedText> {
  if (policy !== 'utf8-lf' && policy !== 'byte-exact') return failure('INVALID_CONTENT_POLICY', 'Unknown text comparison policy.');
  if (!(bytes instanceof Uint8Array)) return failure('INVALID_TEXT_BYTES', 'Expected UTF-8 bytes.');
  if ((bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
      (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return failure('UNSUPPORTED_BOM', 'V1 does not support UTF byte order marks.');
  }
  let rawText: string;
  try { rawText = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return failure('INVALID_UTF8', 'File is not strict UTF-8; no replacement or transcoding was performed.'); }
  const text = rawText.replace(/\r\n/g, '\n');
  if (text.includes('\r')) return failure('UNSUPPORTED_BARE_CR', 'Bare CR line endings are unsupported.');
  const crlfCount = rawText.match(/\r\n/g)?.length ?? 0;
  const lfCount = text.match(/\n/g)?.length ?? 0;
  if (crlfCount > 0 && crlfCount !== lfCount) return failure('UNSUPPORTED_MIXED_LINE_ENDINGS', 'Mixed LF and CRLF endings are unsupported.');
  return success({ text, rawText, comparisonText: policy === 'byte-exact' ? rawText : text, lineEnding: crlfCount ? 'crlf' : 'lf', policy });
}

/** Serialize LF logical text without adding/removing its trailing newline. */
export function encodeText(text: string, lineEnding: LineEnding): Result<Uint8Array> {
  const valid = validateLogicalText(text);
  if (!valid.ok) return valid;
  if (lineEnding !== 'lf' && lineEnding !== 'crlf') return failure('INVALID_LINE_ENDING', 'Unknown line ending style.');
  return success(new TextEncoder().encode(lineEnding === 'crlf' ? text.replace(/\n/g, '\r\n') : text));
}

/** Lossless line tokens, including termination; an empty file has no tokens. */
export function tokenizeLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

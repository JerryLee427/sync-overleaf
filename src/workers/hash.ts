import { sha256 } from '@noble/hashes/sha2.js';

export const HASH_CHUNK_SIZE = 1024 * 1024;
export const SMALL_HASH_LIMIT = 4 * 1024 * 1024;

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
}

export function sha256Bytes(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Incremental hashing bounds temporary buffers; a Blob itself can remain disk-backed. */
export async function sha256Blob(blob: Blob, signal?: AbortSignal, chunkSize = HASH_CHUNK_SIZE): Promise<string> {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new RangeError('Invalid hash chunk size');
  checkCancelled(signal);
  if (blob.size <= SMALL_HASH_LIMIT && globalThis.crypto?.subtle) {
    const buffer = await blob.arrayBuffer();
    checkCancelled(signal);
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    checkCancelled(signal);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  const hash = sha256.create();
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    checkCancelled(signal);
    hash.update(new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer()));
    // Cooperate with cancellation/UI even when the backing Blob reads synchronously.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  checkCancelled(signal);
  return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let offset = 0; offset < a.byteLength; offset += HASH_CHUNK_SIZE) {
    const end = Math.min(offset + HASH_CHUNK_SIZE, a.byteLength);
    for (let i = offset; i < end; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}

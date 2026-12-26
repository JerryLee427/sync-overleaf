import type { BinaryFallback, Result } from '../shared/contracts';
import { failure, success } from './result';

export type BinaryOrdering =
  | { kind: 'verified-edit-order'; newer: 'local' | 'remote'; evidence: string }
  | { kind: 'continuous-observation'; local: BinaryObservation; remote: BinaryObservation; continuityVerified: boolean };
export interface BinaryObservation { epoch: string; sequence: number; batch: string }
export interface BinaryChoiceInput {
  base: Uint8Array;
  local: Uint8Array;
  remote: Uint8Array;
  fallback?: BinaryFallback;
  ordering?: BinaryOrdering;
  /** Explicit opt-in: discovery order is NOT actual edit order. */
  preferLatestObserved?: boolean;
}
export interface BinaryChoice {
  action: 'unchanged' | 'converged' | 'adopt-local' | 'adopt-remote' | 'ask';
  source: 'base' | 'both' | 'local' | 'remote' | null;
  reason: 'unchanged' | 'identical' | 'single-side' | 'verified-order' | 'observed-order' | 'configured-fallback' | 'unordered';
  writeLocal: boolean;
  writeRemote: boolean;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Content decisions only; no deletion handling, mtime comparison, I/O, backup or confirmation. */
export function chooseBinaryVersion(input: BinaryChoiceInput): Result<BinaryChoice> {
  if (![input.base, input.local, input.remote].every((value) => value instanceof Uint8Array)) {
    return failure('INVALID_BINARY_BYTES', 'Binary decisions require three readable byte snapshots. Missing files are structure operations.');
  }
  const fallback = input.fallback ?? 'ask';
  if (!['ask', 'local', 'remote'].includes(fallback)) return failure('INVALID_BINARY_FALLBACK', 'Unknown binary conflict fallback.');
  const choose = (source: 'local' | 'remote', reason: BinaryChoice['reason']) => success<BinaryChoice>({
    action: source === 'local' ? 'adopt-local' : 'adopt-remote', source, reason,
    writeLocal: source === 'remote', writeRemote: source === 'local',
  });
  if (bytesEqual(input.local, input.remote)) {
    const unchanged = bytesEqual(input.base, input.local);
    return success({ action: unchanged ? 'unchanged' : 'converged', source: unchanged ? 'base' : 'both',
      reason: unchanged ? 'unchanged' : 'identical', writeLocal: false, writeRemote: false });
  }
  if (bytesEqual(input.remote, input.base)) return choose('local', 'single-side');
  if (bytesEqual(input.local, input.base)) return choose('remote', 'single-side');
  const ordering = input.ordering;
  if (ordering?.kind === 'verified-edit-order' && (ordering.newer === 'local' || ordering.newer === 'remote') && ordering.evidence.trim()) {
    return choose(ordering.newer, 'verified-order');
  }
  if (ordering?.kind === 'continuous-observation' && input.preferLatestObserved && ordering.continuityVerified) {
    const { local, remote } = ordering;
    if (local.epoch && local.epoch === remote.epoch && local.batch && remote.batch && local.batch !== remote.batch &&
        Number.isSafeInteger(local.sequence) && Number.isSafeInteger(remote.sequence) && local.sequence >= 0 && remote.sequence >= 0 &&
        local.sequence !== remote.sequence) {
      return choose(local.sequence > remote.sequence ? 'local' : 'remote', 'observed-order');
    }
  }
  if (fallback !== 'ask') return choose(fallback, 'configured-fallback');
  return success({ action: 'ask', source: null, reason: 'unordered', writeLocal: false, writeRemote: false });
}

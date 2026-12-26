import type { ConnectionMode, Result } from '../shared/contracts';
import { failure, success } from './result';

/** Validate without renaming, case folding, decoding percent escapes or normalizing Unicode. */
export function validateRelativePath(path: string): Result<string> {
  if (typeof path !== 'string' || path.length === 0 || path.startsWith('/') ||
      /^[A-Za-z]:/.test(path) || path.includes('\\') || /[\u0000-\u001f\u007f]/u.test(path) ||
      path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    return failure('INVALID_RELATIVE_PATH', 'Expected a nonempty /-separated relative path with no traversal or ambiguous separators.', path);
  }
  return success(path);
}

export interface RootComparison {
  matches: boolean;
  namesEqual: boolean;
  /** Both modes always require identical internal relative paths. */
  requireIdenticalRelativePaths: true;
}

export function compareProjectRoots(localName: string, remoteName: string, mode: ConnectionMode): Result<RootComparison> {
  if (typeof localName !== 'string' || typeof remoteName !== 'string' || !localName || !remoteName) {
    return failure('INVALID_ROOT_NAME', 'Both root display names must be nonempty.');
  }
  if (mode !== 'strict' && mode !== 'root-name-flexible') {
    return failure('INVALID_CONNECTION_MODE', 'Unknown connection mode.');
  }
  const namesEqual = localName === remoteName;
  return success({ matches: mode === 'root-name-flexible' || namesEqual, namesEqual, requireIdenticalRelativePaths: true });
}

export interface PathCollisionOptions {
  /** Defaults conservatively to a potentially case-insensitive target. */
  caseSensitive?: boolean;
  unicodeNormalization?: 'none' | 'NFC' | 'NFD';
}
export interface PathCollision {
  first: string;
  second: string;
  reason: 'duplicate' | 'portable-name' | 'file-directory';
}

/** Inputs are file paths; implicit ancestor directories are checked too. Never rename inputs. */
export function detectPathCollisions(paths: readonly string[], options: PathCollisionOptions = {}): Result<PathCollision[]> {
  const normalization = options.unicodeNormalization ?? 'NFC';
  if (!['none', 'NFC', 'NFD'].includes(normalization)) return failure('INVALID_PATH_POLICY', 'Unknown Unicode path policy.');
  const key = (path: string): string => {
    const normalized = normalization === 'none' ? path : path.normalize(normalization);
    return options.caseSensitive ? normalized : normalized.toLowerCase();
  };
  const seen = new Map<string, { path: string; file: boolean; owner: string }>();
  const collisions: PathCollision[] = [];
  for (const path of paths) {
    const valid = validateRelativePath(path);
    if (!valid.ok) return valid;
    const parts = path.split('/');
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join('/');
      const file = length === parts.length;
      const existing = seen.get(key(prefix));
      if (existing) {
        if (existing.file !== file) collisions.push({ first: existing.owner, second: path, reason: 'file-directory' });
        else if (existing.path !== prefix) collisions.push({ first: existing.owner, second: path, reason: 'portable-name' });
        else if (file) collisions.push({ first: existing.owner, second: path, reason: 'duplicate' });
      } else seen.set(key(prefix), { path: prefix, file, owner: path });
    }
  }
  return success(collisions);
}

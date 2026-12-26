import type { Result } from '../../shared/contracts';

/** Boundary validation, independently applied before any directory traversal. No normalization. */
export function validateLocalPath(path: string): Result<string[]> {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(path)) {
    return { ok: false, error: { code: 'unsafe-path', message: 'A safe relative path is required', path } };
  }
  const segments = path.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[:]/.test(part))) {
    return { ok: false, error: { code: 'unsafe-path', message: 'Ambiguous or escaping path rejected', path } };
  }
  return { ok: true, value: segments };
}

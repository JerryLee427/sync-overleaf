import type { Result } from '../shared/contracts';

export const success = <T>(value: T): Result<T> => ({ ok: true, value });
export const failure = (code: string, message: string, path?: string): Result<never> => ({
  ok: false,
  error: { code, message, ...(path === undefined ? {} : { path }) },
});

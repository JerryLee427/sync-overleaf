import ignore from 'ignore';
import type { IgnoreConfig, Result } from '../shared/contracts';
import { validateRelativePath } from './paths';
import { failure, success } from './result';

/** Snapshot these rules in a binding; upgrades must not change an existing binding's scope. */
export const DEFAULT_IGNORE_RULES: readonly string[] = Object.freeze([
  '.git/', '.DS_Store', '.overleaf-syncignore',
  '*.aux', '*.log', '*.fls', '*.fdb_latexmk', '*.synctex.gz',
  '*.toc', '*.lof', '*.lot', '*.out', '*.nav', '*.snm', '*.vrb',
]);

export interface IgnoreMatch { ignored: boolean; unignored: boolean }
export interface IgnoreMatcher {
  readonly rules: readonly string[];
  test(path: string, isDirectory?: boolean): Result<IgnoreMatch>;
  ignores(path: string, isDirectory?: boolean): Result<boolean>;
}

export function createIgnoreMatcher(config: IgnoreConfig): Result<IgnoreMatcher> {
  if (!config || typeof config.useDefaults !== 'boolean' || !Array.isArray(config.rules) ||
      config.rules.some((rule) => typeof rule !== 'string' || rule.includes('\u0000'))) {
    return failure('INVALID_IGNORE_CONFIG', 'Expected a default-rules flag and gitignore-style rule strings.');
  }
  // The config format itself is excluded even in fully custom mode, unless explicitly re-included.
  const rules = Object.freeze([
    ...(config.useDefaults ? DEFAULT_IGNORE_RULES : ['.overleaf-syncignore']), ...config.rules,
  ]);
  const matcher = ignore({ ignorecase: false }).add([...rules]);
  const test = (path: string, isDirectory = false): Result<IgnoreMatch> => {
    const relative = isDirectory && path.endsWith('/') ? path.slice(0, -1) : path;
    const valid = validateRelativePath(relative);
    if (!valid.ok) return valid;
    try {
      const match = matcher.test(relative + (isDirectory ? '/' : ''));
      return success({ ignored: match.ignored, unignored: match.unignored });
    } catch {
      return failure('INVALID_IGNORE_PATH', 'Path could not be matched safely.', path);
    }
  };
  return success({ rules, test, ignores: (path, isDirectory) => {
    const match = test(path, isDirectory);
    return match.ok ? success(match.value.ignored) : match;
  } });
}

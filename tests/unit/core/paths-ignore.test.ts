import { describe, expect, it } from 'vitest';
import { compareProjectRoots, createIgnoreMatcher, detectPathCollisions, validateRelativePath } from '../../../src/core';
import type { Result } from '../../../src/shared/contracts';

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

describe('relative paths and exact root names', () => {
  it.each(['', '/a', '../a', 'a/../b', './a', 'a//b', 'a/', 'C:/a', 'C:a', 'a\\b', '//server/a', 'a\0b', 'a\nb'])('rejects %j', (path) => {
    expect(validateRelativePath(path).ok).toBe(false);
  });
  it.each(['main.tex', 'figures/a.jpg', '中 文/😀.tex', 'a/%2e%2e', 'A.tex', 'e\u0301.tex'])('preserves %j verbatim', (path) => {
    expect(value(validateRelativePath(path))).toBe(path);
  });
  it('only loosens root names; retains path pairing in both modes', () => {
    expect(value(compareProjectRoots('Paper', 'paper', 'strict')).matches).toBe(false);
    expect(value(compareProjectRoots('local', 'online', 'root-name-flexible'))).toEqual({ matches: true, namesEqual: false, requireIdenticalRelativePaths: true });
    expect(value(compareProjectRoots('paper', 'paper', 'strict')).matches).toBe(true);
    expect(value(compareProjectRoots('é', 'e\u0301', 'strict')).matches).toBe(false);
    expect(compareProjectRoots('', 'paper', 'strict').ok).toBe(false);
  });
  it('detects duplicate, implicit directory case/Unicode collisions and file/dir conflicts', () => {
    expect(value(detectPathCollisions(['a.tex', 'a.tex']))[0]?.reason).toBe('duplicate');
    expect(value(detectPathCollisions(['Figures/a.jpg', 'figures/b.jpg']))[0]?.reason).toBe('portable-name');
    expect(value(detectPathCollisions(['é/a.tex', 'e\u0301/b.tex']))[0]?.reason).toBe('portable-name');
    expect(value(detectPathCollisions(['figures', 'figures/a.jpg']))[0]?.reason).toBe('file-directory');
    expect(value(detectPathCollisions(['figures/a.jpg', 'figures']))[0]?.reason).toBe('file-directory');
    expect(value(detectPathCollisions(['A.tex', 'a.tex'], { caseSensitive: true, unicodeNormalization: 'none' }))).toEqual([]);
    expect(detectPathCollisions(['../a']).ok).toBe(false);
  });
});

describe('case-sensitive root gitignore rules', () => {
  const defaults = value(createIgnoreMatcher({ useDefaults: true, rules: [] }));
  it.each(['.git/config', '.DS_Store', 'nested/.DS_Store', 'paper.aux', 'paper.log', 'paper.fls', 'paper.fdb_latexmk', 'paper.synctex.gz', '.overleaf-syncignore'])('excludes %s', (path) => {
    expect(value(defaults.ignores(path))).toBe(true);
  });
  it.each(['paper.pdf', 'paper.bbl', 'ref.bib', 'texMemo.cls', 'style.sty', 'paper.AUX', '.GIT/config', 'build/main.tex'])('includes %s', (path) => {
    expect(value(defaults.ignores(path))).toBe(false);
  });
  it('supports comments, wildcard, root anchor and explicit re-inclusion', () => {
    const matcher = value(createIgnoreMatcher({ useDefaults: true, rules: ['# comment', '/build/*', '!/build/keep.tex', '!paper.aux'] }));
    expect(value(matcher.ignores('build/temp.tex'))).toBe(true);
    expect(value(matcher.ignores('build/keep.tex'))).toBe(false);
    expect(value(matcher.ignores('nested/build/temp.tex'))).toBe(false);
    expect(value(matcher.test('paper.aux')).unignored).toBe(true);
  });
  it('requires re-including a parent directory before its children', () => {
    const blocked = value(createIgnoreMatcher({ useDefaults: false, rules: ['build/', '!build/keep.tex'] }));
    expect(value(blocked.ignores('build/keep.tex'))).toBe(true);
    const allowed = value(createIgnoreMatcher({ useDefaults: false, rules: ['build/', '!build/', 'build/*', '!build/keep.tex'] }));
    expect(value(allowed.ignores('build/keep.tex'))).toBe(false);
    expect(value(allowed.ignores('build/', true))).toBe(false);
  });
  it('custom mode replaces defaults and snapshots caller config', () => {
    const rules = ['*.tmp'];
    const matcher = value(createIgnoreMatcher({ useDefaults: false, rules }));
    rules.push('*.tex');
    expect(value(matcher.ignores('main.tex'))).toBe(false);
    expect(value(matcher.ignores('main.aux'))).toBe(false);
    expect(value(matcher.ignores('main.tmp'))).toBe(true);
    expect(value(matcher.ignores('.overleaf-syncignore'))).toBe(true);
    expect(matcher.ignores('../secret').ok).toBe(false);
  });
});

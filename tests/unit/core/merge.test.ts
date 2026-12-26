import { describe, expect, it } from 'vitest';
import { buildTextChanges, reconcileText } from '../../../src/core';
import type { Result } from '../../../src/shared/contracts';
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message); return result.value; }
const code = <T>(result: Result<T>) => result.ok ? 'ok' : result.error.code;

describe('B/L/R decision plans', () => {
  it.each([
    ['', '', '', 'unchanged', '', false, false],
    ['a', 'a', 'a', 'unchanged', 'a', false, false],
    ['a', 'b', 'a', 'local-to-remote', 'b', false, true],
    ['a', 'a', 'b', 'remote-to-local', 'b', true, false],
    ['a', 'b', 'b', 'converged', 'b', false, false],
    ['', 'same\n', 'same\n', 'converged', 'same\n', false, false],
    ['a', '', 'a', 'local-to-remote', '', false, true],
  ] as const)('plans %j %j %j', (base, local, remote, action, target, writeLocal, writeRemote) => {
    const plan = value(reconcileText({ base, local, remote }));
    expect(plan).toMatchObject({ action, target, writeLocal, writeRemote });
  });
  it('requires verification before promoting a converged changed baseline', () => {
    expect(value(reconcileText({ base: '', local: 'x', remote: 'x' })).requiresVerification).toBe(true);
  });
});

describe('conservative three-way line merge', () => {
  const base = 'title\n\nfirst\n\nsecond\n\nlast';
  const local = 'preface😀\ntitle\n\nfirst\n\nsecond\n\nlast';
  const remote = 'title\n\nfirst\n\nSECOND\n\nlast';
  it.each([[local, remote], [remote, local]])('retains front insertion and later edit across coordinate shifts', (l, r) => {
    const plan = value(reconcileText({ base, local: l, remote: r }));
    expect(plan.target).toBe('preface😀\ntitle\n\nfirst\n\nSECOND\n\nlast');
    expect(plan.action).toBe('merged');
    expect(plan.writeLocal && plan.writeRemote).toBe(true);
    const changes = value(buildTextChanges(r, plan.target));
    let target = r;
    for (const change of [...changes].reverse()) target = target.slice(0, change.from) + change.insert + target.slice(change.to);
    expect(target).toBe(plan.target);
  });
  it('merges separate paragraphs and retains EOF without adding a newline', () => {
    const plan = value(reconcileText({ base, local: base.replace('first', 'FIRST'), remote: base.replace('last', 'LAST😀') }));
    expect(plan.target).toBe(base.replace('first', 'FIRST').replace('last', 'LAST😀'));
    expect(plan.target.endsWith('\n')).toBe(false);
  });
  it('deduplicates the same insertion while merging independent additional changes', () => {
    const b = 'a\n\nb\n\nc\n\nd\n';
    const l = 'shared\na\n\nB\n\nc\n\nd\n';
    const r = 'shared\na\n\nb\n\nc\n\nD\n';
    expect(value(reconcileText({ base: b, local: l, remote: r })).target).toBe('shared\na\n\nB\n\nc\n\nD\n');
  });
  it('deduplicates the same replacement alongside separate changes', () => {
    const b = 'a\n\nb\n\nc\n\nd\n';
    const l = b.replace('a', 'A').replace('b', 'B');
    const r = b.replace('a', 'A').replace('d', 'D');
    expect(value(reconcileText({ base: b, local: l, remote: r })).target).toBe(b.replace('a', 'A').replace('b', 'B').replace('d', 'D'));
  });
  it.each([
    ['line\n', 'L\n', 'R\n', 'TEXT_CONFLICT_OVERLAP'],
    ['a\nb\n', 'a\nL\nb\n', 'a\nR\nb\n', 'TEXT_CONFLICT_SAME_ANCHOR'],
    ['', 'L', 'R', 'TEXT_CONFLICT_SAME_ANCHOR'],
    ['a\n', 'a\nL\n', 'a\nR\n', 'TEXT_CONFLICT_SAME_ANCHOR'],
    ['a\nb\nc\n', 'a\nc\n', 'a\nB\nc\n', 'TEXT_CONFLICT_OVERLAP'],
  ])('rejects overlapping or competing insertions without conflict-marker output', (b, l, r, expected) => {
    const result = reconcileText({ base: b, local: l, remote: r });
    expect(code(result)).toBe(expected);
    expect(result).not.toHaveProperty('value');
  });
  it('keeps adjacent changed blocks conservative when diff3 cannot separate them', () => {
    expect(reconcileText({ base: 'a\nb\nc\n', local: 'A\nb\nc\n', remote: 'a\nB\nc\n' }).ok).toBe(false);
  });
  it('expands a repeated 3-line window until a unique anchor is found', () => {
    const block = 'x\nx\nx\nchange\nx\nx\nx\n';
    const b = 'start\n' + block + 'middle\n' + block + 'end\n\ntail\n';
    const l = b.replace('change', 'CHANGED');
    const r = b.replace('tail', 'TAIL');
    expect(value(reconcileText({ base: b, local: l, remote: r })).target).toBe(l.replace('tail', 'TAIL'));
  });
  it('rejects a repeated old-fragment window still ambiguous at ten context lines', () => {
    const pad = 'x\n'.repeat(15);
    const block = pad + 'change\n' + pad;
    const b = 'start\n' + block + 'middle\n' + block + 'end\n\ntail\n';
    expect(code(reconcileText({ base: b, local: b.replace('change', 'CHANGED'), remote: b.replace('tail', 'TAIL') }))).toBe('TEXT_CONFLICT_REPEATED_CONTEXT');
  });
  it('rejects ambiguous repeated-context insertion anchors', () => {
    const pad = 'x\n'.repeat(30);
    const b = 'start\n' + pad + 'middle\n' + pad + 'end\n\ntail\n';
    const at = b.indexOf('x\n') + 15 * 2;
    const l = b.slice(0, at) + 'inserted\n' + b.slice(at);
    expect(code(reconcileText({ base: b, local: l, remote: b.replace('tail', 'TAIL') }))).toBe('TEXT_CONFLICT_REPEATED_CONTEXT');
  });
  it('does not let a shared hunk bypass ambiguous context when other edits differ', () => {
    const pad = 'x\n'.repeat(15);
    const block = pad + 'change\n' + pad;
    const b = 'start\n' + block + 'middle\n' + block + 'end\n\ntail\n';
    const common = b.replace('change', 'CHANGED');
    expect(code(reconcileText({ base: b, local: common.replace('start', 'START'), remote: common.replace('tail', 'TAIL') }))).toBe('TEXT_CONFLICT_REPEATED_CONTEXT');
  });
  it('rejects a possible block move instead of silently inferring intent', () => {
    const b = 'start\nmove\n\nkeep\n\ntail\n';
    const l = 'start\n\nkeep\nmove\n\ntail\n';
    expect(code(reconcileText({ base: b, local: l, remote: b.replace('tail', 'TAIL') }))).toBe('TEXT_CONFLICT_POSSIBLE_MOVE');
  });
  it('validates logical inputs before taking a single-sided fast path', () => {
    expect(reconcileText({ base: '', local: '\ud800', remote: '' }).ok).toBe(false);
    expect(reconcileText({ base: 'a\r\n', local: 'a\r\n', remote: 'a\r\n' }).ok).toBe(false);
  });
});

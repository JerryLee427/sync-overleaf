// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.overleaf.com/project/project-1","pretendToBeVisual":true}
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditorFixture } from '../../fixtures/overleaf/editor';
import { validateTextChanges } from '../../../src/page-bridge';

const fixtures: ReturnType<typeof createEditorFixture>[] = [];
const create = (options: Parameters<typeof createEditorFixture>[0] = {}) => { const f = createEditorFixture(options); fixtures.push(f); return f; };
afterEach(() => { for (const f of fixtures.splice(0)) f.dispose(); window.history.replaceState(null, '', '/project/project-1'); });
const errorCode = (v: { ok: boolean; error?: { code: string } }) => v.error?.code;

describe('page-owned real CodeMirror lifecycle and local transactions', () => {
  it('captures the page-exported plugin and submits one non-overlapping UTF-16 transaction', async () => {
    const f = create(); const before = await f.adapter.readActiveText(); expect(before.ok).toBe(true);
    const request = await f.patch({ changes: [{ from: 6, to: 8, insert: '🐱', expectedDeleted: '😀' }, { from: 19, to: 25, insert: 'SECOND', expectedDeleted: 'second' }] });
    const result = await f.adapter.applyActiveText(request);
    expect(result.ok && result.value.state).toBe('submitted');
    expect(f.view.state.doc.toString()).toBe('first 🐱 paragraph\nSECOND paragraph\n');
    expect(f.counts().changes).toBe(1);
    const after = await f.adapter.readActiveText(); expect(after.ok && after.value.generation).toBe(1);
    const confirmation = await f.adapter.confirmSaved(request.operationId);
    expect(confirmation.ok && confirmation.value.state).toBe('confirmed');
  });
  it('production captures an editor but cannot borrow fixture identity or server ACK', async () => {
    const f = create({ production: true }); const caps = await f.adapter.probeCapabilities();
    expect(caps.ok && caps.value.applyActiveText.state).toBe('unverified');
    expect(caps.ok && caps.value.confirmSaved.state).toBe('unverified');
    expect(errorCode(await f.adapter.readActiveText())).toBe('IDENTITY_UNVERIFIED');
    expect(f.counts()).toEqual({ changes: 0, confirmations: 0 });
  });
  it('rejects old generation after a collaborator transaction', async () => {
    const f = create(); const request = await f.patch(); f.view.dispatch({ changes: { from: 0, insert: 'remote ' } });
    expect(errorCode(await f.adapter.applyActiveText(request))).toBe('STALE_GENERATION');
    expect(f.view.state.doc.toString().startsWith('remote first')).toBe(true);
  });
  it('invalidates epoch on plugin destroy/recreation and on model identity switch', async () => {
    const f = create(); const request = await f.patch(); f.recapture();
    expect(errorCode(await f.adapter.applyActiveText(request))).toBe('STALE_EDITOR');
    const next = await f.patch(); f.switchIdentity({ documentId: 'doc-2', modelEpoch: 'model-2', path: 'other.tex' });
    expect(errorCode(await f.adapter.applyActiveText(next))).toBe('STALE_EDITOR');
    const snapshot = await f.adapter.readActiveText(); expect(snapshot.ok && snapshot.value.documentId).toBe('doc-2');
  });
  it('destroy clears captured view and dispose clears listeners', async () => {
    const f = create(); f.view.destroy(); expect(errorCode(await f.adapter.readActiveText())).toBe('EDITOR_UNAVAILABLE');
    f.bridge.dispose(); expect(errorCode(await f.adapter.readActiveText())).toBe('DISPOSED');
  });
  it('blocks mismatched projects and page navigation', async () => {
    const f = create(); const request = await f.patch(); f.switchIdentity({ projectId: 'other-project' });
    expect(errorCode(await f.adapter.applyActiveText(request))).toBe('WRONG_DOCUMENT');
    f.switchIdentity({ projectId: 'project-1' }); window.history.replaceState(null, '', '/project/other-project');
    expect(errorCode(await f.adapter.applyActiveText(request))).toBe('WRONG_PROJECT'); expect(f.counts().changes).toBe(0);
  });
  it.each([{ writable: false }, { trackChanges: true }, { commentsCompatible: false }])('blocks unverified metadata/writable state %o', async update => {
    const f = create(); const request = await f.patch(); f.switchIdentity(update);
    expect(errorCode(await f.adapter.applyActiveText(request))).toBe('WRITE_UNVERIFIED');
    const caps = await f.adapter.probeCapabilities(); expect(caps.ok && caps.value.applyActiveText.state).toBe('unverified');
  });
  it('does not apply an operation twice even after later editor changes', async () => {
    const f = create(); const request = await f.patch(); await f.adapter.applyActiveText(request);
    f.view.dispatch({ changes: { from: f.view.state.doc.length, insert: 'later\n' } });
    expect((await f.adapter.applyActiveText(request)).ok).toBe(true); expect(f.counts().changes).toBe(2);
    expect(errorCode(await f.adapter.applyActiveText({ ...request, changes: [{ from: 0, to: 5, insert: 'OTHER', expectedDeleted: 'first' }] }))).toBe('OPERATION_REUSED');
  });
  it.each(['unknown', 'wrong-document', 'throw'] as const)('lost/unrelated ACK stays unconfirmed (%s), never retries editor dispatch', async ack => {
    const f = create(); f.setAck(ack); const request = await f.patch(); await f.adapter.applyActiveText(request);
    const result = await f.adapter.confirmSaved(request.operationId); expect(result.ok && result.value.state).toBe('unconfirmed');
    await f.adapter.applyActiveText(request); expect(f.counts().changes).toBe(1);
    expect(errorCode(await f.adapter.confirmSaved('absent-op'))).toBe('UNKNOWN_OPERATION');
  });
  it('transaction filters cannot be reported as successful submission confirmation', async () => {
    const f = create({ filterTransactions: true }); const result = await f.adapter.applyActiveText(await f.patch());
    expect(result.ok && result.value.state).toBe('unconfirmed'); expect(f.counts().changes).toBe(0);
    const confirm = await f.adapter.confirmSaved('op-1'); expect(confirm.ok && confirm.value.state).toBe('unconfirmed'); expect(f.counts().confirmations).toBe(0);
  });
  it('confirmed operation remains confirmed when later legitimate edits change its text', async () => {
    const f = create(); await f.adapter.applyActiveText(await f.patch()); await f.adapter.confirmSaved('op-1');
    f.view.dispatch({ changes: { from: 0, insert: 'later ' } });
    const result = await f.adapter.confirmSaved('op-1'); expect(result.ok && result.value.state).toBe('confirmed');
    expect(f.counts().confirmations).toBe(1);
    expect((await f.adapter.applyActiveText(await f.patch({ operationId: 'op-2' }))).ok).toBe(false);
  });
  it('can recheck a previously missing ACK without re-dispatching text', async () => {
    const f = create(); f.setAck('unknown'); const request = await f.patch();
    await f.adapter.applyActiveText(request); await f.adapter.confirmSaved(request.operationId);
    f.setAck('confirmed'); const confirmed = await f.adapter.confirmSaved(request.operationId);
    expect(confirmed.ok && confirmed.value.state).toBe('confirmed');
    expect((await f.adapter.applyActiveText(request)).ok).toBe(true);
    expect(f.counts()).toEqual({ changes: 1, confirmations: 2 });
  });
  it('coalesces concurrent confirmations for the same operation', async () => {
    const f = create(); await f.adapter.applyActiveText(await f.patch());
    const results = await Promise.all([f.adapter.confirmSaved('op-1'), f.adapter.confirmSaved('op-1')]);
    expect(results.every(result => result.ok && result.value.state === 'confirmed')).toBe(true);
    expect(f.counts().confirmations).toBe(1);
  });
  it('a dispatch error after side effects is journaled and cannot be blindly replayed', async () => {
    const f = create(); const request = await f.patch(); const dispatch = f.view.dispatch.bind(f.view);
    const spy = vi.spyOn(f.view, 'dispatch').mockImplementation((...args: Parameters<typeof f.view.dispatch>) => { dispatch(...args); throw new Error('after editor side effects'); });
    const result = await f.adapter.applyActiveText(request); expect(result.ok && result.value.state).toBe('unconfirmed');
    spy.mockRestore(); await f.adapter.applyActiveText(request); expect(f.counts().changes).toBe(1);
    const confirmed = await f.adapter.confirmSaved(request.operationId); expect(confirmed.ok && confirmed.value.state).toBe('unconfirmed');
  });
  it('refuses ambiguous simultaneous editors', async () => {
    const first = create(); const second = create(); first.recapture();
    expect(errorCode(await first.adapter.readActiveText())).toBe('AMBIGUOUS_EDITOR');
    second.dispose(); expect((await first.adapter.readActiveText()).ok).toBe(true);
  });
});

describe('unsafe patch rejection without side effects', () => {
  it.each([
    [{ from: 0, to: 5, insert: 'changed', expectedDeleted: 'wrong' }],
    [{ from: 7, to: 8, insert: 'x', expectedDeleted: '\ude00' }],
    [{ from: 0, to: 5, insert: 'x', expectedDeleted: 'first' }, { from: 4, to: 5, insert: 'y', expectedDeleted: 't' }],
    [{ from: 0, to: 0, insert: 'x', expectedDeleted: '' }, { from: 0, to: 0, insert: 'y', expectedDeleted: '' }],
    [{ from: 0, to: 0, insert: '\ud800', expectedDeleted: '' }],
    [{ from: 0, to: 0, insert: '\r\n', expectedDeleted: '' }],
  ].map(changes => ({ changes })))('rejects stale/overlapping/split Unicode patch %#', async ({ changes }) => {
    const f = create(); const request = await f.patch({ changes }); expect((await f.adapter.applyActiveText(request)).ok).toBe(false); expect(f.counts().changes).toBe(0);
  });
  it('rejects whole-file replacement including tiled deletion', async () => {
    const f = create(); const text = f.view.state.doc.toString();
    const request = await f.patch({ changes: [{ from: 0, to: 5, insert: 'new', expectedDeleted: text.slice(0, 5) }, { from: 5, to: text.length, insert: '', expectedDeleted: text.slice(5) }] });
    expect(errorCode(await f.adapter.applyActiveText(request))).toBe('FULL_TEXT_REPLACEMENT'); expect(f.counts().changes).toBe(0);
  });
  it('allows insertion into a verified empty document and rejects oversized result', async () => {
    const f = create({ text: '' }); const request = await f.patch({ changes: [{ from: 0, to: 0, insert: 'new\n', expectedDeleted: '' }] });
    expect((await f.adapter.applyActiveText(request)).ok).toBe(true);
    expect(validateTextChanges('xx', { ...request, changes: [{ from: 0, to: 0, insert: 'a'.repeat(262144), expectedDeleted: '' }] }).ok).toBe(false);
  });
});

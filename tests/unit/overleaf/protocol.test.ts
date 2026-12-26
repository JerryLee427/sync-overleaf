// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.overleaf.com/project/project-1"}
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOverleafAdapter, BRIDGE_CHANNEL, isBridgeRequest, isBridgeReply, isApplyTextRequest, isSaveEvidence, type BridgeRequest } from '../../../src/adapters/overleaf';
import { createEditorFixture, fixtureContext } from '../../fixtures/overleaf/editor';
const fixtures: ReturnType<typeof createEditorFixture>[] = [];
const create = () => { const f = createEditorFixture(); fixtures.push(f); return f; };
afterEach(() => { for (const f of fixtures.splice(0)) f.dispose(); vi.restoreAllMocks(); });
const probe = (): BridgeRequest => ({ channel: BRIDGE_CHANNEL, protocolVersion: 1, direction: 'request', ...fixtureContext, requestId: 'req-1', method: 'probeCapabilities', payload: null });
const errorCode = (v: { ok: boolean; error?: { code: string } }) => v.error?.code;

describe('narrow page/extension schemas and correlation', () => {
  it.each([
    { ...probe(), method: 'fetch' }, { ...probe(), unexpected: '/etc/passwd' }, { ...probe(), payload: {} },
    { ...probe(), protocolVersion: 2 }, { ...probe(), sessionId: '' }, { ...probe(), projectId: '../x' },
    { ...probe(), method: 'confirmSaved', payload: { operationId: 'op-1', path: 'other.tex' } },
  ])('rejects invalid command %#', raw => { expect(isBridgeRequest(raw)).toBe(false); });
  it('requires bounded expectedDeleted and integer positions', async () => {
    const f = create(); const request = await f.patch();
    expect(isApplyTextRequest(request)).toBe(true);
    expect(isApplyTextRequest({ ...request, changes: [{ from: 0, to: 5, insert: 'x' }] })).toBe(false);
    expect(isApplyTextRequest({ ...request, changes: [{ from: 0.5, to: 1, insert: 'x', expectedDeleted: '' }] })).toBe(false);
    expect(isApplyTextRequest({ ...request, changes: [{ from: 0, to: 0, insert: 'x'.repeat(262145), expectedDeleted: '' }] })).toBe(false);
    expect(isApplyTextRequest({ ...request, changes: Array.from({ length: 257 }, () => ({ from: 0, to: 0, insert: 'x', expectedDeleted: '' })) })).toBe(false);
  });
  it('ignores stale session/binding/project envelopes rather than replying', async () => {
    const f = create();
    for (const key of ['sessionId', 'bindingId', 'projectId'] as const) expect(await f.bridge.handleRequest({ ...probe(), [key]: 'stale' })).toBeNull();
    expect(await f.bridge.handleRequest({ ...probe(), method: 'eval' })).toBeNull();
  });
  it('MAIN listener checks event source/origin and emits a correlated reply only', async () => {
    const f = create(); const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    window.dispatchEvent(new MessageEvent('message', { data: probe(), source: null, origin: window.location.origin }));
    window.dispatchEvent(new MessageEvent('message', { data: probe(), source: window, origin: 'https://evil.invalid' }));
    expect(post).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent('message', { data: probe(), source: window, origin: window.location.origin }));
    await Promise.resolve(); await Promise.resolve();
    expect(post).toHaveBeenCalledTimes(1); expect(isBridgeReply(post.mock.calls[0]?.[0])).toBe(true);
    f.bridge.dispose(); window.dispatchEvent(new MessageEvent('message', { data: probe(), source: window, origin: window.location.origin }));
    await Promise.resolve(); expect(post).toHaveBeenCalledTimes(1);
  });
  it.each(['requestId', 'sessionId', 'bindingId', 'projectId', 'method', 'extra'] as const)('adapter rejects uncorrelated/extra %s reply', async key => {
    const f = create();
    const adapter = createOverleafAdapter({ async request(request) { return { ...(await f.bridge.handleRequest(request)), [key]: 'wrong' }; } }, fixtureContext);
    expect(errorCode(await adapter.probeCapabilities())).toBe('INVALID_REPLY');
  });
  it('adapter rejects mismatched document project and unverified read snapshot', async () => {
    const f = create();
    for (const update of [{ projectId: 'wrong' }, { identityVerified: false }, { path: '../outside.tex' }]) {
      const adapter = createOverleafAdapter({ async request(request) {
        const response = await f.bridge.handleRequest(request);
        if (!response?.result.ok) throw new Error('bad fixture');
        return { ...response, result: { ok: true, value: { ...response.result.value, ...update } } };
      } }, fixtureContext);
      expect((await adapter.readActiveText()).ok).toBe(false);
    }
  });
  it('confirmed evidence requires revision and cannot attach revision to submitted/unknown', () => {
    expect(isSaveEvidence({ operationId: 'op-1', state: 'confirmed', description: 'saved' })).toBe(false);
    expect(isSaveEvidence({ operationId: 'op-1', state: 'submitted', description: 'submitted', revision: 'r1' })).toBe(false);
    expect(isSaveEvidence({ operationId: 'op-1', state: 'confirmed', description: 'saved', revision: 'r1' })).toBe(true);
  });
  it('transport errors report an unknown outcome and never retry automatically', async () => {
    const f = create(); const request = await f.patch(); let calls = 0;
    const adapter = createOverleafAdapter({ async request(raw) { calls++; await f.bridge.handleRequest(raw); throw new Error('reply lost'); } }, fixtureContext);
    expect(errorCode(await adapter.applyActiveText(request))).toBe('TRANSPORT_UNKNOWN'); expect(calls).toBe(1); expect(f.counts().changes).toBe(1);
    await f.adapter.applyActiveText(request); expect(f.counts().changes).toBe(1);
  });
  it('rejects wrong operation evidence', async () => {
    const f = create(); const request = await f.patch();
    const adapter = createOverleafAdapter({ async request(raw) { const response = await f.bridge.handleRequest(raw); if (!response?.result.ok) return response; return { ...response, result: { ok: true, value: { ...response.result.value, operationId: 'wrong-op' } } }; } }, fixtureContext);
    expect(errorCode(await adapter.applyActiveText(request))).toBe('INVALID_REPLY'); expect(f.counts().changes).toBe(1);
  });
  it('tree, unopened docs and binary capabilities stay explicitly unsupported', async () => {
    const f = create(); const caps = await f.adapter.probeCapabilities();
    expect(caps.ok && caps.value.listProjectFiles.state).toBe('unsupported');
    expect(errorCode(await f.adapter.listProjectFiles())).toBe('UNSUPPORTED');
    expect(errorCode(await f.adapter.readBinary('Overleaf-logo.jpg'))).toBe('UNSUPPORTED');
    expect(errorCode(await f.adapter.writeBinary('Overleaf-logo.jpg', new Uint8Array()))).toBe('UNSUPPORTED');
  });
  it('disposed adapter never sends another request', async () => {
    const transport = { request: vi.fn(async () => null) }; const adapter = createOverleafAdapter(transport, fixtureContext); adapter.dispose();
    expect(errorCode(await adapter.probeCapabilities())).toBe('DISPOSED'); expect(transport.request).not.toHaveBeenCalled();
  });
  it('accepts transport-owned binding context and rejects a late reply after dispose', async () => {
    const f = create(); let release!: (v: unknown) => void;
    const adapter = createOverleafAdapter({ context: fixtureContext, request: raw => new Promise(resolve => { release = async () => resolve(await f.bridge.handleRequest(raw)); }) });
    const pending = adapter.probeCapabilities(); adapter.dispose(); release(null);
    expect(errorCode(await pending)).toBe('DISPOSED');
    expect(() => createOverleafAdapter({ request: async () => null })).toThrow('bound context');
  });
});

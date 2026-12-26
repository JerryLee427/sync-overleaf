// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { isConsoleSender, parseProjectUrl, routeDiagnostic, validateDiagnosticRequest } from '../../src/background';
import { createPageTransport, diagnosticContext } from '../../src/content';
import { BRIDGE_CHANNEL, createOverleafAdapter, type BridgeRequest } from '../../src/adapters/overleaf';

const projectId = '0123456789abcdef01234567';
const url = `https://www.overleaf.com/project/${projectId}`;
const sender = { id: 'extension-id', url: 'chrome-extension://extension-id/sync.html', frameId: 0 };
const input = { type: 'platform:diagnose', protocolVersion: 1, requestId: 'request-1', tabId: 5, projectId };

describe('extension diagnostic authorization', () => {
  it('accepts only supported origins and exact project URL identity', () => {
    expect(parseProjectUrl(url)).toEqual({ origin: 'https://www.overleaf.com', projectId });
    for (const unsafe of ['http://www.overleaf.com/project/' + projectId, 'https://www.overleaf.com.evil.test/project/' + projectId, 'https://www.overleaf.com/project/../other', 'https://www.overleaf.com/project/short', url + '/nested']) expect(parseProjectUrl(unsafe)).toBeUndefined();
    expect(isConsoleSender(sender, 'extension-id')).toBe(true);
    expect(isConsoleSender({ ...sender, frameId: 1 }, 'extension-id')).toBe(false);
    expect(isConsoleSender({ ...sender, url }, 'extension-id')).toBe(false);
  });
  it('accepts an extension-process sender without frame metadata but rejects unknown tab frames', () => {
    expect(isConsoleSender({ id: 'extension-id', url: sender.url }, 'extension-id')).toBe(true);
    expect(isConsoleSender({ id: 'extension-id', url: sender.url, tab: { id: 1 } as chrome.tabs.Tab }, 'extension-id')).toBe(false);
  });
  it('rejects unknown fields, invalid IDs and write-like payloads', () => {
    expect(validateDiagnosticRequest(input)).toBe(true);
    for (const invalid of [{ ...input, path: '../secret' }, { ...input, tabId: NaN }, { ...input, requestId: 'x'.repeat(81) }, { ...input, type: 'applyActiveText' }, { ...input, protocolVersion: 2 }]) expect(validateDiagnosticRequest(invalid)).toBe(false);
  });
  it('routes an authorized diagnostic exactly once without any file access API', async () => {
    const forward = vi.fn(async () => ({ status: 'unknown' }));
    const result = await routeDiagnostic(input, sender, 'extension-id', async () => ({ url }), forward);
    expect(result).toEqual({ ok: true, value: { status: 'unknown' } });
    expect(forward).toHaveBeenCalledExactlyOnceWith(5, input);
  });
  it('blocks forged senders and stale project selection before forwarding', async () => {
    const forward = vi.fn();
    expect((await routeDiagnostic(input, { ...sender, id: 'another-extension' }, 'extension-id', async () => ({ url }), forward)).ok).toBe(false);
    expect((await routeDiagnostic(input, sender, 'extension-id', async () => ({ url: url.replace(projectId, 'f'.repeat(24)) }), forward)).ok).toBe(false);
    expect(forward).not.toHaveBeenCalled();
  });
  it('discards results when navigation occurred during the request', async () => {
    const getTab = vi.fn().mockResolvedValueOnce({ url }).mockResolvedValueOnce({ url: 'https://overleaf.com/project/' + projectId });
    const result = await routeDiagnostic(input, sender, 'extension-id', getTab, async () => ({ forged: 'success' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PROJECT_CHANGED');
  });
  it('returns unavailable rather than an empty successful project on transport errors', async () => {
    const result = await routeDiagnostic(input, sender, 'extension-id', async () => ({ url }), async () => { throw new Error('disconnected'); });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PAGE_UNAVAILABLE');
  });
});

describe('isolated relay is diagnostic-only', () => {
  function request(): BridgeRequest & { method: 'probeCapabilities'; payload: null } {
    return { channel: BRIDGE_CHANNEL, protocolVersion: 1, direction: 'request', ...diagnosticContext(projectId), requestId: 'probe-1', method: 'probeCapabilities', payload: null };
  }
  it('rejects a valid but unauthorized read/write command before posting it', async () => {
    const post = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const transport = createPageTransport(window, diagnosticContext(projectId));
    await expect(transport.request({ ...request(), method: 'readActiveText' })).rejects.toThrow('capability probe');
    expect(post).not.toHaveBeenCalled(); post.mockRestore();
  });
  it('expires a probe and never accepts a stale or unsolicited page response', async () => {
    const transport = createPageTransport(window, diagnosticContext(projectId), 10);
    const pending = transport.request(request());
    const { payload: _payload, ...envelope } = request();
    const reply = { ...envelope, direction: 'response', requestId: 'old-request', result: { ok: false, error: { code: 'UNSUPPORTED', message: 'unknown' } } };
    window.dispatchEvent(new MessageEvent('message', { data: reply, source: window, origin: window.location.origin }));
    await expect(pending).rejects.toThrow('timeout');
  });
  it('checks reply schema, source and correlation before reporting capability', async () => {
    const context = diagnosticContext(projectId);
    const transport = createPageTransport(window, context, 200);
    const adapter = createOverleafAdapter(transport, context);
    const post = vi.spyOn(window, 'postMessage').mockImplementation((value: unknown) => {
      const request = value as BridgeRequest;
      const capability = { state: 'unverified', reason: 'Offline diagnostic fixture; no hosted evidence' };
      const { payload: _payload, ...envelope } = request;
      const reply = { ...envelope, direction: 'response', result: { ok: true, value: { readActiveText: capability, applyActiveText: capability, confirmSaved: capability, listProjectFiles: capability, readBinary: capability, writeBinary: capability } } };
      setTimeout(() => {
        window.dispatchEvent(new MessageEvent('message', { source: null, origin: window.location.origin, data: reply }));
        window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin, data: reply }));
      }, 0);
    });
    const result = await adapter.probeCapabilities();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.applyActiveText.state).toBe('unverified');
    adapter.dispose(); post.mockRestore();
  });
});

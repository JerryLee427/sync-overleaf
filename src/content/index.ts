import { createOverleafAdapter, isBridgeReply, isBridgeRequest, matchesContext, type BridgeContext, type BridgeRequest, type OverleafTransport } from '../adapters/overleaf';
import { parseProjectUrl, validateDiagnosticRequest } from '../background';

/** Correlation only: MAIN/page code is not an authentication boundary. */
export function diagnosticContext(projectId: string): BridgeContext {
  return { sessionId: `diagnostic:${projectId}`, bindingId: `readonly:${projectId}`, projectId };
}
export function createPageTransport(win: Window, context: BridgeContext, timeoutMs = 3000): OverleafTransport {
  let pending = false;
  return {
    request(request: BridgeRequest): Promise<unknown> {
      if (!isBridgeRequest(request) || !matchesContext(request, context) || request.method !== 'probeCapabilities' || pending) {
        return Promise.reject(new Error('Only one extension-issued capability probe is allowed'));
      }
      pending = true;
      return new Promise((resolve, reject) => {
        const finish = () => { pending = false; win.clearTimeout(timer); win.removeEventListener('message', onMessage); };
        const onMessage = (event: MessageEvent<unknown>) => {
          if (event.source !== win || event.origin !== win.location.origin || !isBridgeReply(event.data)) return;
          if (!matchesContext(event.data, context) || event.data.requestId !== request.requestId || event.data.method !== request.method) return;
          finish(); resolve(event.data);
        };
        const timer = win.setTimeout(() => { finish(); reject(new Error('Page bridge timeout')); }, timeoutMs);
        win.addEventListener('message', onMessage);
        win.postMessage(request, win.location.origin);
      });
    },
  };
}

export function installContentRelay(win: Window = window): void {
  chrome.runtime.onMessage.addListener((input: unknown, sender, reply) => {
    const project = parseProjectUrl(win.location.href);
    if (sender.id !== chrome.runtime.id || !validateDiagnosticRequest(input) || !project || input.projectId !== project.projectId) {
      reply({ ok: false, error: { code: 'INVALID_REQUEST', message: 'Rejected page diagnostic context' } });
      return false;
    }
    const context = diagnosticContext(project.projectId);
    const adapter = createOverleafAdapter(createPageTransport(win, context), context);
    void adapter.probeCapabilities().then((result) => {
      adapter.dispose();
      if (parseProjectUrl(win.location.href)?.projectId !== project.projectId) reply({ ok: false, error: { code: 'PROJECT_CHANGED', message: 'Page navigated during diagnostic' } });
      else reply(result);
    });
    return true;
  });
}

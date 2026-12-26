import type { Result } from '../shared/contracts';

export interface DiagnosticRequest {
  type: 'platform:diagnose';
  protocolVersion: 1;
  requestId: string;
  tabId: number;
  projectId: string;
}

export function parseProjectUrl(value: unknown): { origin: string; projectId: string } | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (!['https://www.overleaf.com', 'https://overleaf.com'].includes(url.origin)) return undefined;
    const match = /^\/project\/([a-f0-9]{24})\/?$/.exec(url.pathname);
    if (!match?.[1]) return undefined;
    return { origin: url.origin, projectId: match[1] };
  } catch { return undefined; }
}

export function validateDiagnosticRequest(value: unknown): value is DiagnosticRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 5 && v.type === 'platform:diagnose' && v.protocolVersion === 1
    && typeof v.requestId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(v.requestId)
    && typeof v.tabId === 'number' && Number.isSafeInteger(v.tabId) && v.tabId >= 0
    && typeof v.projectId === 'string' && /^[a-f0-9]{24}$/.test(v.projectId);
}

export function isConsoleSender(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  // Chrome omits frameId for extension-process senders without a tab.
  if (sender.id !== extensionId || (sender.frameId !== undefined && sender.frameId !== 0)
    || (sender.tab !== undefined && sender.frameId !== 0)) return false;
  return sender.url === `chrome-extension://${extensionId}/sync.html`;
}

export async function routeDiagnostic(
  input: unknown,
  sender: chrome.runtime.MessageSender,
  extensionId: string,
  getTab: (id: number) => Promise<{ url?: string | undefined }>,
  sendToTab: (id: number, message: DiagnosticRequest) => Promise<unknown>,
): Promise<Result<unknown>> {
  if (!isConsoleSender(sender, extensionId) || !validateDiagnosticRequest(input)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: '拒绝非控制台来源或不合法的诊断请求。' } };
  }
  try {
    const target = parseProjectUrl((await getTab(input.tabId)).url);
    if (!target || target.projectId !== input.projectId) return { ok: false, error: { code: 'PROJECT_CHANGED', message: '目标标签页已切换项目。' } };
    const result = await sendToTab(input.tabId, input);
    const current = parseProjectUrl((await getTab(input.tabId)).url);
    if (!current || current.projectId !== input.projectId || current.origin !== target.origin) return { ok: false, error: { code: 'PROJECT_CHANGED', message: '诊断期间目标页面已变化。' } };
    return { ok: true, value: result };
  } catch {
    return { ok: false, error: { code: 'PAGE_UNAVAILABLE', message: '无法访问该项目页面，请刷新 Overleaf 标签页后重试。', retryable: true } };
  }
}

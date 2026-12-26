import type { ActiveTextSnapshot, ApplyTextRequest, OverleafCapabilities, Result, SaveEvidence, SyncError } from '../../shared/contracts';

export const BRIDGE_CHANNEL = 'sync-overleaf/page-bridge' as const;
export const PROTOCOL_VERSION = 1 as const;
export const MAX_TEXT_LENGTH = 262_144;
export const MAX_CHANGES = 256;
export const MAX_MESSAGE_LENGTH = 1_048_576;
export interface BridgeContext { sessionId: string; bindingId: string; projectId: string }
interface Envelope extends BridgeContext { channel: typeof BRIDGE_CHANNEL; protocolVersion: 1; requestId: string }
export type BridgeCommand =
  | { method: 'probeCapabilities'; payload: null }
  | { method: 'readActiveText'; payload: null }
  | { method: 'applyActiveText'; payload: ApplyTextRequest }
  | { method: 'confirmSaved'; payload: { operationId: string } };
export type BridgeRequest = Envelope & { direction: 'request' } & BridgeCommand;
export type BridgeReply = Envelope & { direction: 'response'; method: BridgeCommand['method']; result: Result<OverleafCapabilities | ActiveTextSnapshot | SaveEvidence> };

export function failure<T = never>(code: string, message: string): Result<T> { return { ok: false, error: { code, message } }; }
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, required: string[], optional: string[] = []) => required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));
export const isIdentifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 160 && /^[A-Za-z0-9_.:-]+$/.test(v);
const string = (v: unknown, max = 1024): v is string => typeof v === 'string' && v.length <= max;
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const isRelativeDocumentPath = (v: unknown): v is string => string(v) && v.length > 0 && !v.startsWith('/') && !v.includes('\\') && !/[\u0000-\u001f\u007f]/.test(v) && !/^[A-Za-z]:/.test(v) && v.split('/').every(p => p !== '' && p !== '.' && p !== '..');
export function isApplyTextRequest(v: unknown): v is ApplyTextRequest {
  if (!object(v) || !keys(v, ['operationId', 'projectId', 'documentId', 'editorEpoch', 'expectedGeneration', 'changes']) || !isIdentifier(v.operationId) || !isIdentifier(v.projectId) || !isIdentifier(v.documentId) || !isIdentifier(v.editorEpoch) || !integer(v.expectedGeneration) || !Array.isArray(v.changes) || v.changes.length === 0 || v.changes.length > MAX_CHANGES) return false;
  let total = 0;
  for (const c of v.changes) {
    if (!object(c) || !keys(c, ['from', 'to', 'insert', 'expectedDeleted']) || !integer(c.from) || !integer(c.to) || c.to < c.from || c.to > MAX_TEXT_LENGTH || !string(c.insert, MAX_TEXT_LENGTH) || !string(c.expectedDeleted, MAX_TEXT_LENGTH) || c.expectedDeleted.length !== c.to - c.from) return false;
    total += c.insert.length + c.expectedDeleted.length;
  }
  return total <= MAX_TEXT_LENGTH * 2;
}
const validContext = (v: Record<string, unknown>) => v.channel === BRIDGE_CHANNEL && v.protocolVersion === 1 && isIdentifier(v.requestId) && isIdentifier(v.sessionId) && isIdentifier(v.bindingId) && isIdentifier(v.projectId);
const bounded = (v: unknown) => { try { return JSON.stringify(v).length <= MAX_MESSAGE_LENGTH; } catch { return false; } };
export function isBridgeRequest(v: unknown): v is BridgeRequest {
  if (!object(v) || !keys(v, ['channel', 'protocolVersion', 'direction', 'sessionId', 'bindingId', 'requestId', 'projectId', 'method', 'payload']) || !validContext(v) || v.direction !== 'request' || !bounded(v)) return false;
  if (v.method === 'probeCapabilities' || v.method === 'readActiveText') return v.payload === null;
  if (v.method === 'applyActiveText') return isApplyTextRequest(v.payload) && v.payload.projectId === v.projectId;
  return v.method === 'confirmSaved' && object(v.payload) && keys(v.payload, ['operationId']) && isIdentifier(v.payload.operationId);
}
function isError(v: unknown): v is SyncError {
  return object(v) && keys(v, ['code', 'message'], ['path', 'retryable']) && isIdentifier(v.code) && string(v.message) && (v.path === undefined || isRelativeDocumentPath(v.path)) && (v.retryable === undefined || typeof v.retryable === 'boolean');
}
export function isCapabilities(v: unknown): v is OverleafCapabilities {
  const names = ['readActiveText', 'applyActiveText', 'confirmSaved', 'listProjectFiles', 'readBinary', 'writeBinary'];
  return object(v) && keys(v, names) && names.every(k => { const c = v[k]; return object(c) && keys(c, ['state', 'reason']) && ['supported', 'unsupported', 'unverified'].includes(String(c.state)) && string(c.reason); });
}
export function isActiveTextSnapshot(v: unknown): v is ActiveTextSnapshot {
  return object(v) && keys(v, ['projectId', 'documentId', 'path', 'text', 'editorEpoch', 'generation', 'identityVerified']) && isIdentifier(v.projectId) && isIdentifier(v.documentId) && isRelativeDocumentPath(v.path) && string(v.text, MAX_TEXT_LENGTH) && isIdentifier(v.editorEpoch) && integer(v.generation) && typeof v.identityVerified === 'boolean';
}
export function isSaveEvidence(v: unknown): v is SaveEvidence {
  return object(v) && keys(v, ['operationId', 'state', 'description'], ['revision']) && isIdentifier(v.operationId) && ['submitted', 'confirmed', 'unconfirmed'].includes(String(v.state)) && string(v.description) && (v.revision === undefined || (string(v.revision, 160) && v.revision.length > 0)) && (v.state !== 'confirmed' || v.revision !== undefined) && (v.state === 'confirmed' || v.revision === undefined);
}
export function isBridgeReply(v: unknown): v is BridgeReply {
  if (!object(v) || !keys(v, ['channel', 'protocolVersion', 'direction', 'sessionId', 'bindingId', 'requestId', 'projectId', 'method', 'result']) || !validContext(v) || v.direction !== 'response' || !bounded(v) || !['probeCapabilities', 'readActiveText', 'applyActiveText', 'confirmSaved'].includes(String(v.method)) || !object(v.result)) return false;
  if (v.result.ok === false) return keys(v.result, ['ok', 'error']) && isError(v.result.error);
  if (v.result.ok !== true || !keys(v.result, ['ok', 'value'])) return false;
  if (v.method === 'probeCapabilities') return isCapabilities(v.result.value);
  if (v.method === 'readActiveText') return isActiveTextSnapshot(v.result.value);
  return isSaveEvidence(v.result.value);
}
export function matchesContext(v: BridgeContext, expected: BridgeContext): boolean { return v.sessionId === expected.sessionId && v.bindingId === expected.bindingId && v.projectId === expected.projectId; }

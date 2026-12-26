import type { ActiveTextSnapshot, ApplyTextRequest, FileEntry, OverleafCapabilities, Result, SaveEvidence } from '../../shared/contracts';
import { BRIDGE_CHANNEL, PROTOCOL_VERSION, failure, isBridgeReply, isBridgeRequest, isIdentifier, matchesContext, type BridgeCommand, type BridgeContext, type BridgeRequest } from './protocol';
export * from './protocol';

/** Implemented by the extension relay, which must enforce tab/task authorization. */
export interface OverleafTransport { context?: BridgeContext; request(request: BridgeRequest): Promise<unknown> }
export function createOverleafAdapter(transport: OverleafTransport, context = transport.context) {
  if (!context) throw new TypeError('Bridge transport requires a bound context');
  if (!isIdentifier(context.sessionId) || !isIdentifier(context.bindingId) || !isIdentifier(context.projectId)) throw new TypeError('Invalid bridge context');
  const boundContext = { ...context };
  let disposed = false;
  async function call<T>(command: BridgeCommand): Promise<Result<T>> {
    if (disposed) return failure('DISPOSED', 'Overleaf adapter is disposed');
    const request = { channel: BRIDGE_CHANNEL, protocolVersion: PROTOCOL_VERSION, direction: 'request' as const, ...boundContext, requestId: crypto.randomUUID(), ...command } as BridgeRequest;
    if (!isBridgeRequest(request)) return failure('INVALID_REQUEST', 'Invalid or oversized bridge command');
    let raw: unknown;
    try { raw = await transport.request(request); } catch { return failure('TRANSPORT_UNKNOWN', 'Bridge transport failed; a submitted operation must be reconciled before retry'); }
    if (disposed) return failure('DISPOSED', 'Adapter disposed while awaiting reply');
    if (!isBridgeReply(raw) || !matchesContext(raw, boundContext) || raw.requestId !== request.requestId || raw.method !== request.method) return failure('INVALID_REPLY', 'Bridge reply failed schema or correlation checks');
    if (raw.result.ok) {
      const value = raw.result.value;
      if (request.method === 'readActiveText' && ('projectId' in value) && (value.projectId !== boundContext.projectId || !value.identityVerified)) return failure('IDENTITY_UNVERIFIED', 'Active document identity is unverified');
      if ((request.method === 'applyActiveText' || request.method === 'confirmSaved') && ('operationId' in value) && value.operationId !== request.payload.operationId) return failure('INVALID_REPLY', 'Save evidence operation mismatch');
      if (request.method === 'applyActiveText' && ('state' in value) && value.state === 'confirmed') return failure('INVALID_REPLY', 'Dispatch cannot itself provide server confirmation');
    }
    return raw.result as Result<T>;
  }
  const unsupported = <T>(name: string): Promise<Result<T>> => Promise.resolve(failure('UNSUPPORTED', `${name} has no verified Overleaf implementation`));
  return {
    probeCapabilities: () => call<OverleafCapabilities>({ method: 'probeCapabilities', payload: null }),
    readActiveText: () => call<ActiveTextSnapshot>({ method: 'readActiveText', payload: null }),
    applyActiveText: (request: ApplyTextRequest) => call<SaveEvidence>({ method: 'applyActiveText', payload: request }),
    confirmSaved: (operationId: string) => call<SaveEvidence>({ method: 'confirmSaved', payload: { operationId } }),
    listProjectFiles: () => unsupported<FileEntry[]>('Project tree'),
    readBinary: (_path: string) => unsupported<Uint8Array>('Binary download'),
    writeBinary: (_path: string, _bytes: Uint8Array) => unsupported<SaveEvidence>('Binary upload'),
    dispose: () => { disposed = true; },
  };
}
export type OverleafAdapter = ReturnType<typeof createOverleafAdapter>;

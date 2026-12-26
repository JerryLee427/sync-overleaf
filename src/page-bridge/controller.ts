import type { EditorView, ViewUpdate } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import type { ActiveTextSnapshot, ApplyTextRequest, OverleafCapabilities, Result, SaveEvidence } from '../shared/contracts';
import { BRIDGE_CHANNEL, PROTOCOL_VERSION, MAX_TEXT_LENGTH, failure, isApplyTextRequest, isBridgeRequest, isIdentifier, isRelativeDocumentPath, isSaveEvidence, matchesContext, type BridgeContext, type BridgeReply } from '../adapters/overleaf/protocol';

export interface PageBridgeOptions extends BridgeContext { window?: Window }
interface CapturedEditor { view: EditorView; epoch: string; generation: number; identityKey?: string }
export interface VerifiedEditorIdentity {
  projectId: string; documentId: string; path: string;
  /** A verified identity continuity token; changes on document model replacement. */
  modelEpoch: string;
  writable: boolean; trackChanges: boolean; commentsCompatible: boolean;
}
export interface CorrelatedConfirmation {
  projectId: string; documentId: string; editorEpoch: string;
  evidence: SaveEvidence;
}
/** Internal injection seam for OFFLINE fixtures only; absent from production index API. */
export interface FixtureProviders {
  identity(view: EditorView): Result<VerifiedEditorIdentity>;
  confirmSubmitted(request: ApplyTextRequest, snapshot: ActiveTextSnapshot): Promise<Result<CorrelatedConfirmation>>;
}
interface Operation { request: ApplyTextRequest; fingerprint: string; snapshot: ActiveTextSnapshot; evidence: SaveEvidence; dispatchUncertain: boolean }
const MAX_OPERATIONS = 1000;
const allowedOrigins = new Set(['https://www.overleaf.com', 'https://overleaf.com']);
function projectFromLocation(win: Window): string | null {
  if (!allowedOrigins.has(win.location.origin)) return null;
  return /^\/project\/([A-Za-z0-9_-]+)\/?$/.exec(win.location.pathname)?.[1] ?? null;
}
function validIdentity(v: VerifiedEditorIdentity): boolean {
  return isIdentifier(v.projectId) && isIdentifier(v.documentId) && isRelativeDocumentPath(v.path) && isIdentifier(v.modelEpoch) && typeof v.writable === 'boolean' && typeof v.trackChanges === 'boolean' && typeof v.commentsCompatible === 'boolean';
}
function splitsSurrogate(text: string, pos: number): boolean {
  if (pos === 0 || pos === text.length) return false;
  const left = text.charCodeAt(pos - 1), right = text.charCodeAt(pos);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}
function validUnicode(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) { const next = text.charCodeAt(++i); if (!(next >= 0xdc00 && next <= 0xdfff)) return false; }
    else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}
export function validateTextChanges(text: string, request: ApplyTextRequest): Result<void> {
  if (!isApplyTextRequest(request) || text.length > MAX_TEXT_LENGTH) return failure('INVALID_PATCH', 'Patch schema or text size is unsupported');
  let previousTo = -1, previousFrom = -1, deleted = 0, inserted = 0;
  for (const change of request.changes) {
    if (change.from < previousTo || change.from === previousFrom || change.to > text.length || splitsSurrogate(text, change.from) || splitsSurrogate(text, change.to) || !validUnicode(change.insert) || change.insert.includes('\r') || change.insert.startsWith('\uFEFF')) return failure('INVALID_PATCH', 'Changes must be sorted, non-overlapping UTF-16 ranges with valid LF text');
    if (text.slice(change.from, change.to) !== change.expectedDeleted) return failure('STALE_TEXT', 'Expected deleted text no longer matches the editor');
    if (change.from === change.to && change.insert.length === 0) return failure('INVALID_PATCH', 'Empty change is not an edit');
    deleted += change.to - change.from; inserted += change.insert.length;
    previousTo = change.to; previousFrom = change.from;
  }
  if (text.length > 0 && deleted === text.length) return failure('FULL_TEXT_REPLACEMENT', 'Replacing or deleting all document text is forbidden by the local transaction bridge');
  if (text.length - deleted + inserted > MAX_TEXT_LENGTH) return failure('TEXT_TOO_LARGE', 'Result exceeds active-text bridge limit');
  return { ok: true, value: undefined };
}

export function createPageBridgeController(options: PageBridgeOptions, fixture?: FixtureProviders) {
  const win = options.window ?? window;
  const context: BridgeContext = { sessionId: options.sessionId, bindingId: options.bindingId, projectId: options.projectId };
  if (!isIdentifier(context.sessionId) || !isIdentifier(context.bindingId) || !isIdentifier(context.projectId)) throw new TypeError('Invalid bridge context');
  const editors = new Map<EditorView, CapturedEditor>();
  const operations = new Map<string, Operation>();
  const pendingConfirmations = new Map<string, Promise<Result<SaveEvidence>>>();
  let disposed = false;
  function active(): Result<CapturedEditor> {
    if (disposed) return failure('DISPOSED', 'Page bridge is disposed');
    if (projectFromLocation(win) !== context.projectId) return failure('WRONG_PROJECT', 'Page is not the bound Overleaf project');
    if (editors.size !== 1) return failure(editors.size ? 'AMBIGUOUS_EDITOR' : 'EDITOR_UNAVAILABLE', 'Exactly one captured editor is required');
    return { ok: true, value: editors.values().next().value! };
  }
  function identified(): Result<{ editor: CapturedEditor; identity: VerifiedEditorIdentity }> {
    const result = active(); if (!result.ok) return result;
    if (!fixture) return failure('IDENTITY_UNVERIFIED', 'Third-party editor API does not expose verified document identity');
    let identity: Result<VerifiedEditorIdentity>;
    try { identity = fixture.identity(result.value.view); } catch { return failure('IDENTITY_UNVERIFIED', 'Document identity provider failed'); }
    if (!identity.ok) return identity;
    if (!validIdentity(identity.value) || identity.value.projectId !== context.projectId) return failure('WRONG_DOCUMENT', 'Verified identity does not belong to the bound project');
    const editor = result.value;
    const identityKey = JSON.stringify([identity.value.projectId, identity.value.documentId, identity.value.path, identity.value.modelEpoch]);
    if (editor.identityKey !== undefined && editor.identityKey !== identityKey) { editor.epoch = crypto.randomUUID(); editor.generation = 0; }
    editor.identityKey = identityKey;
    return { ok: true, value: { editor, identity: identity.value } };
  }
  function snapshot(): Result<ActiveTextSnapshot> {
    const result = identified(); if (!result.ok) return result;
    const { editor, identity } = result.value;
    const text = editor.view.state.doc.toString();
    if (text.length > MAX_TEXT_LENGTH) return failure('TEXT_TOO_LARGE', 'Active document exceeds bridge limit');
    return { ok: true, value: { projectId: identity.projectId, documentId: identity.documentId, path: identity.path, text, editorEpoch: editor.epoch, generation: editor.generation, identityVerified: true } };
  }
  function capabilities(): OverleafCapabilities {
    const identity = identified();
    const readable = identity.ok;
    const compatible = identity.ok && identity.value.identity.writable && !identity.value.identity.trackChanges && identity.value.identity.commentsCompatible;
    const unsupported = { state: 'unsupported' as const, reason: 'No verified project file/binary API implemented' };
    return {
      readActiveText: { state: readable ? 'supported' : 'unverified', reason: readable ? 'Captured editor and document identity verified (offline provider)' : identity.error.message },
      applyActiveText: { state: compatible && !!fixture ? 'supported' : 'unverified', reason: compatible && fixture ? 'Offline identity, writable state, metadata compatibility and correlated confirmation provider available' : 'Verified document identity, writable/metadata state and server confirmation are required' },
      confirmSaved: { state: readable && !!fixture ? 'supported' : 'unverified', reason: fixture && readable ? 'Offline correlated confirmation provider available' : 'No observable verified server ACK chain' },
      listProjectFiles: { ...unsupported }, readBinary: { ...unsupported }, writeBinary: { ...unsupported },
    };
  }
  function apply(request: ApplyTextRequest): Result<SaveEvidence> {
    if (!isApplyTextRequest(request) || request.projectId !== context.projectId) return failure('INVALID_PATCH', 'Invalid patch or project');
    const current = identified(); if (!current.ok) return current;
    const { editor, identity } = current.value;
    const prior = operations.get(request.operationId);
    const fingerprint = JSON.stringify(request);
    if (prior) return prior.fingerprint === fingerprint ? { ok: true, value: prior.evidence.state === 'confirmed' ? { operationId: request.operationId, state: 'submitted', description: 'Already submitted; retrieve existing server evidence with confirmSaved' } : { ...prior.evidence } } : failure('OPERATION_REUSED', 'Operation ID already belongs to another patch');
    if (!fixture || !identity.writable || identity.trackChanges || !identity.commentsCompatible) return failure('WRITE_UNVERIFIED', 'Writable state, collaboration metadata compatibility and confirmation must be verified');
    if (identity.documentId !== request.documentId || editor.epoch !== request.editorEpoch) return failure('STALE_EDITOR', 'Document identity or editor epoch changed');
    if (editor.generation !== request.expectedGeneration) return failure('STALE_GENERATION', 'Editor changed since patch snapshot');
    const text = editor.view.state.doc.toString();
    const valid = validateTextChanges(text, request); if (!valid.ok) return valid;
    if (operations.size >= MAX_OPERATIONS) return failure('OPERATION_LIMIT', 'Operation journal full; pause and reconcile before creating a new bridge session');
    const copied = JSON.parse(fingerprint) as ApplyTextRequest;
    const before: ActiveTextSnapshot = { projectId: identity.projectId, documentId: identity.documentId, path: identity.path, text, editorEpoch: editor.epoch, generation: editor.generation, identityVerified: true };
    const evidence: SaveEvidence = { operationId: request.operationId, state: 'submitted', description: 'Normal local editor transaction submitted; server confirmation pending' };
    const record: Operation = { request: copied, fingerprint, snapshot: before, evidence, dispatchUncertain: false };
    // Journal BEFORE dispatch: dispatch can throw after side effects, so never blindly replay.
    operations.set(request.operationId, record);
    try {
      editor.view.dispatch({ changes: copied.changes.map(({ from, to, insert }) => ({ from, to, insert })) });
      let expected = text;
      for (let i = copied.changes.length - 1; i >= 0; i--) { const c = copied.changes[i]!; expected = expected.slice(0, c.from) + c.insert + expected.slice(c.to); }
      if (editor.view.state.doc.toString() !== expected) {
        record.dispatchUncertain = true;
        record.evidence = { operationId: request.operationId, state: 'unconfirmed', description: 'Editor filtered or transformed transaction; reconcile before retry' };
      }
      record.snapshot = { ...before, text: editor.view.state.doc.toString(), generation: editor.generation };
    } catch { record.dispatchUncertain = true; record.evidence = { operationId: request.operationId, state: 'unconfirmed', description: 'Dispatch outcome unknown; reconcile before retry' }; }
    return { ok: true, value: { ...record.evidence } };
  }
  async function confirm(operationId: string): Promise<Result<SaveEvidence>> {
    const result = active(); if (!result.ok) return result;
    const record = operations.get(operationId);
    if (!record) return failure('UNKNOWN_OPERATION', 'No submitted operation in this page session; reconcile persisted intent');
    if (record.evidence.state === 'confirmed' || record.dispatchUncertain) return { ok: true, value: { ...record.evidence } };
    const existing = pendingConfirmations.get(operationId); if (existing) return existing;
    const confirmation = (async (): Promise<Result<SaveEvidence>> => {
      let correlated: Result<CorrelatedConfirmation>;
      try { correlated = await fixture!.confirmSubmitted(JSON.parse(record.fingerprint) as ApplyTextRequest, { ...record.snapshot }); }
      catch { correlated = failure('CONFIRMATION_UNKNOWN', 'Server confirmation unavailable'); }
      const page = active(); if (!page.ok) return page;
      if (correlated.ok && correlated.value.projectId === record.request.projectId && correlated.value.documentId === record.request.documentId && correlated.value.editorEpoch === record.request.editorEpoch && isSaveEvidence(correlated.value.evidence) && correlated.value.evidence.operationId === operationId && correlated.value.evidence.state === 'confirmed') record.evidence = { ...correlated.value.evidence };
      else record.evidence = { operationId, state: 'unconfirmed', description: 'No verified correlated server revision; baseline must not advance' };
      return { ok: true, value: { ...record.evidence } };
    })();
    pendingConfirmations.set(operationId, confirmation);
    try { return await confirmation; } finally { pendingConfirmations.delete(operationId); }
  }
  async function handleRequest(raw: unknown): Promise<BridgeReply | null> {
    if (!isBridgeRequest(raw) || !matchesContext(raw, context)) return null;
    let result: Result<OverleafCapabilities | ActiveTextSnapshot | SaveEvidence>;
    if (disposed) result = failure('DISPOSED', 'Page bridge is disposed');
    else if (raw.method === 'probeCapabilities') result = { ok: true, value: capabilities() };
    else if (raw.method === 'readActiveText') result = snapshot();
    else if (raw.method === 'applyActiveText') result = apply(raw.payload);
    else result = await confirm(raw.payload.operationId);
    return { channel: BRIDGE_CHANNEL, protocolVersion: PROTOCOL_VERSION, direction: 'response', ...context, requestId: raw.requestId, method: raw.method, result };
  }
  function onExtensions(event: Event) {
    if (disposed) return;
    const detail: unknown = (event as CustomEvent).detail;
    if (!detail || typeof detail !== 'object') return;
    const candidate = detail as { CodeMirror?: { ViewPlugin?: { define?: (create: (view: EditorView) => { update(update: ViewUpdate): void; destroy(): void }) => Extension } }; extensions?: unknown[] };
    const define = candidate.CodeMirror?.ViewPlugin?.define;
    if (typeof define !== 'function' || !Array.isArray(candidate.extensions)) return;
    try {
      const plugin = define(view => {
        const captured: CapturedEditor = { view, epoch: crypto.randomUUID(), generation: 0 };
        if (!disposed) editors.set(view, captured);
        return { update(update) { if (!disposed && update.docChanged && editors.get(view) === captured) captured.generation++; }, destroy() { if (editors.get(view) === captured) editors.delete(view); } };
      });
      candidate.extensions.push(plugin);
    } catch { /* Unsupported page API: capabilities remain unverified. */ }
  }
  const onMessage = (event: MessageEvent) => {
    if (event.source !== win || event.origin !== win.location.origin || !isBridgeRequest(event.data) || !matchesContext(event.data, context)) return;
    void handleRequest(event.data).then(reply => { if (reply && !disposed) win.postMessage(reply, win.location.origin); });
  };
  win.addEventListener('UNSTABLE_editor:extensions', onExtensions);
  win.addEventListener('message', onMessage);
  // Source-defined late injection hook. No DOM mutation and no editor text dispatch here.
  win.dispatchEvent(new Event('editor:extension-loaded'));
  return {
    handleRequest,
    dispose() { if (disposed) return; disposed = true; editors.clear(); win.removeEventListener('UNSTABLE_editor:extensions', onExtensions); win.removeEventListener('message', onMessage); },
  };
}

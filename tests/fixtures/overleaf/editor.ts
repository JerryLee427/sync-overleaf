import { EditorState, Compartment, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { createPageBridgeController, type CorrelatedConfirmation, type FixtureProviders, type VerifiedEditorIdentity } from '../../../src/page-bridge/controller';
import { installPageBridge } from '../../../src/page-bridge';
import { createOverleafAdapter, type BridgeRequest } from '../../../src/adapters/overleaf';
import type { ApplyTextRequest, Result } from '../../../src/shared/contracts';

export const fixtureContext = { sessionId: 'fixture-session', bindingId: 'fixture-binding', projectId: 'project-1' };
export function createEditorFixture(options: { production?: boolean; text?: string; filterTransactions?: boolean } = {}) {
  let identity: VerifiedEditorIdentity = { projectId: fixtureContext.projectId, documentId: 'doc-1', path: 'main.tex', modelEpoch: 'model-1', writable: true, trackChanges: false, commentsCompatible: true };
  let ack: 'confirmed' | 'unknown' | 'wrong-document' | 'throw' = 'confirmed';
  let confirmations = 0, changes = 0;
  const providers: FixtureProviders = {
    identity: () => ({ ok: true, value: { ...identity } }),
    async confirmSubmitted(request): Promise<Result<CorrelatedConfirmation>> {
      confirmations++;
      if (ack === 'throw') throw new Error('lost ACK');
      if (ack === 'unknown') return { ok: false, error: { code: 'CONFIRMATION_UNKNOWN', message: 'ACK unavailable' } };
      return { ok: true, value: { projectId: request.projectId, documentId: ack === 'wrong-document' ? 'wrong-doc' : request.documentId, editorEpoch: request.editorEpoch, evidence: { operationId: request.operationId, state: 'confirmed', revision: `server-revision-${confirmations}`, description: 'Offline server correlated ACK fixture' } } };
    },
  };
  const bridge = options.production ? installPageBridge({ ...fixtureContext, window }) : createPageBridgeController({ ...fixtureContext, window }, providers);
  const compartment = new Compartment();
  function extension(): Extension[] {
    const extensions: Extension[] = [];
    window.dispatchEvent(new CustomEvent('UNSTABLE_editor:extensions', { detail: { CodeMirror: { EditorState, EditorView, ViewPlugin }, extensions } }));
    return extensions;
  }
  const parent = document.createElement('div'); document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc: options.text ?? 'first 😀 paragraph\nsecond paragraph\n', extensions: [compartment.of(extension()), EditorView.updateListener.of(update => { if (update.docChanged) changes++; }), ...(options.filterTransactions ? [EditorState.transactionFilter.of(() => [])] : [])] }) });
  const adapter = createOverleafAdapter({ request: (request: BridgeRequest) => bridge.handleRequest(request) }, fixtureContext);
  return {
    bridge, adapter, view, parent,
    switchIdentity(update: Partial<VerifiedEditorIdentity>) { identity = { ...identity, ...update }; },
    setAck(state: typeof ack) { ack = state; },
    counts: () => ({ confirmations, changes }),
    recapture() { view.dispatch({ effects: compartment.reconfigure(extension()) }); },
    async patch(overrides: Partial<ApplyTextRequest> = {}): Promise<ApplyTextRequest> {
      const read = await adapter.readActiveText(); if (!read.ok) throw new Error(read.error.code);
      return { operationId: 'op-1', projectId: read.value.projectId, documentId: read.value.documentId, editorEpoch: read.value.editorEpoch, expectedGeneration: read.value.generation, changes: [{ from: 0, to: 5, insert: 'FIRST', expectedDeleted: 'first' }], ...overrides };
    },
    dispose() { adapter.dispose(); view.destroy(); bridge.dispose(); parent.remove(); },
  };
}

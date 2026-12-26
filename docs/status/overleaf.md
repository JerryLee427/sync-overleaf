# Overleaf module status

Owner: overleaf. Updated: 2026-10-10. Implementation and offline verification complete. No live cloud writes or browser operations. Production stays fail-closed.

## Public API / platform integration

`src/page-bridge/index.ts`: `installPageBridge({ sessionId, bindingId, projectId, window? })` installs MAIN listeners and returns `{ dispose, handleRequest }`. Production entry NEVER accepts fixture identity/ACK providers. `validateTextChanges(text, request)` is also exported. Only type imports of npm CodeMirror enter production source; runtime plugin construction uses page-owned `CodeMirror.ViewPlugin` from `UNSTABLE_editor:extensions`. One `editor:extension-loaded` event requests source-defined late capture. Plugin destroy/dispose invalidates captured editor; more than one captured view is ambiguous and blocked.

`src/adapters/overleaf/index.ts`: `createOverleafAdapter(transport)` accepts `{ context: { sessionId, bindingId, projectId }, request(request): Promise<unknown> }`. Alternatively pass context as second argument. Methods: `probeCapabilities`, `readActiveText`, `applyActiveText(ApplyTextRequest)`, `confirmSaved(operationId)`, `listProjectFiles`, `readBinary(path)`, `writeBinary(path, bytes)`, `dispose`. All expected failures use shared `Result<T>`. Binary/tree methods explicitly return UNSUPPORTED and do not send messages.

Re-exported protocol API: `BridgeRequest`, `BridgeReply`, `BridgeContext`, `isBridgeRequest`, `isBridgeReply`, `isApplyTextRequest`, `isActiveTextSnapshot`, `isCapabilities`, `isSaveEvidence`, `isRelativeDocumentPath`, `matchesContext`, `BRIDGE_CHANNEL`, `PROTOCOL_VERSION`. Requests/replies use channel `sync-overleaf/page-bridge`, protocolVersion 1, direction, sessionId/bindingId/requestId/projectId, method and payload/result. Methods: probeCapabilities/readActiveText (null payload), applyActiveText (shared request), confirmSaved ({ operationId }). Response echoes method and correlation fields. Unknown keys/combinations are rejected. Platform can validate these envelopes before/after relaying; MAIN also checks window source, origin, session, binding and project. A session nonce is NOT authentication against page code: relay must authorize extension-issued task/tab/file binding independently. No page requests local filesystem operations.

## Implemented behavior / safety boundaries

Identity providers are confined to the internal offline test seam in `controller.ts`, absent from the production index signature. Production verifies only Overleaf origin/project URL and captured view availability; it cannot verify document ID/path, writable state, Track Changes/comments compatibility or correlated server ACK. Therefore read/apply/confirm capabilities are unverified, reading returns IDENTITY_UNVERIFIED and writing is rejected. UI must keep cloud-write controls disabled.

Offline provider supplies identity/model continuity token and explicit metadata compatibility. Writes synchronously validate bound project/document, view epoch, generation, expectedDeleted, sorted non-overlapping UTF-16 ranges and Unicode boundaries, then dispatch ONE ordinary local CodeMirror changes transaction. No await between check and dispatch, no remote OT annotations, DOM assignment, full-text replacement or file upload. Whole-document deletion/replacement (including tiled full deletion) is conservatively forbidden. Empty-document insertion is allowed in verified fixtures. Limit: 262,144 UTF-16 code units, 256 changes, 1,048,576-character JSON envelope, 1,000 journaled operations per session; journal refuses new operations when full rather than evicting dedup entries. This is prototype scope, not a benchmark.

Operation intent is recorded before dispatch. Duplicate ID+identical patch never dispatches again; changed patch with same ID rejects. Filtered/throwing dispatch produces unconfirmed and cannot pretend ACK. Confirmation must correlate op/project/document/editor epoch and include a server revision. Missing/wrong/lost ACK stays unconfirmed; repeated confirmSaved can recheck without replaying text. Concurrent confirmations coalesce. Once confirmed, later legitimate editor changes do not erase prior operation evidence. Journal is page-memory only; restarted bridge returns UNKNOWN_OPERATION, requiring persisted engine reconciliation rather than automatic replay.

## Executed checks

`npx vitest run tests/unit/overleaf`: **50 tests / 2 files passed** on 2026-10-10. Real npm CodeMirror EditorState/EditorView/ViewPlugin runs in jsdom, with fixture identity and ACK service. Covers capture/destroy/recreation, model switch, project mismatch/navigation, old generation, metadata/read-only gate, emoji UTF-16 changes, expectedDeleted, overlap/full replacement/oversize rejection, duplicate IDs, post-side-effect dispatch errors, transaction filtering, ACK loss/mismatch/recheck/coalescing, later edits, bounded schemas, source/origin/session correlation, forged replies, transport ambiguity, dispose and unsupported tree/binary.

Owned-module strict typecheck passed (exit 0):

```sh
npx tsc --ignoreConfig --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --skipLibCheck --module ESNext --moduleResolution Bundler --target ES2022 --lib ES2022,DOM,DOM.Iterable --types node,vitest/globals src/adapters/overleaf/index.ts src/adapters/overleaf/protocol.ts src/page-bridge/index.ts src/page-bridge/controller.ts tests/fixtures/overleaf/editor.ts tests/unit/overleaf/bridge.test.ts tests/unit/overleaf/protocol.test.ts
```

Initial whole-repo typecheck saw in-progress local/platform errors; owned errors were fixed. Final whole-repo checks belong to platform. Initial fixture run failed because Vitest 5 expects flat docblock environment options; corrected and all subsequent module runs pass. jsdom is installed by platform, no module-owned dependency/package changes. No fixtures under tests/Memo_Template were edited.

## Source evidence / remaining online gates

Read official pinned `third-party-extensions.ts` with read-only curl, SHA `28ad3b03b71cb4311decdcb55c36b33ec10d72db`: event detail is `{ CodeMirror, CodeMirrorVim, extensions }`; CodeMirror includes ViewPlugin; `editor:extension-loaded` reconfigures third-party compartment. It does not export document identity/ACK. Source: https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/frontend/js/features/source-editor/extensions/third-party-extensions.ts . Source evidence does not prove SaaS compatibility.

Still unverified: current hosted hook / editor bundle; safe document model+tree identity association and continuity; read-only/comments/Track Changes compatibility; correlated OT/history-OT server revision and collaborator visibility; extension MAIN/ISOLATED runtime channel in real Chrome. Still unimplemented: unopened-document activation, project tree, binary read/write and structural operations. No endpoint guessed or full-upload fallback.

Next controlled live gate, owned by coordinator/browser controller: use separately authorized disposable project copy, verify ID on repeated switch/close/reopen, normal patch undo/collaboration and reliable ACK including disconnect/lost response, then refresh and independent collaborator read. Only after those gates implement production identity/confirmation providers. Offline fixture success must not unlock production writes.

## Git delivery

Implementation commit: `78107b5a3893eaf7041f89a8d42580cdd9fb5dfb` (`feat(overleaf): add fail-closed editor bridge and verified offline transactions`). Committed under serial shared-index lock, only owned paths. No branch switch, worktree, push, reset/stash or package changes. This status-only follow-up records the implementation hash.

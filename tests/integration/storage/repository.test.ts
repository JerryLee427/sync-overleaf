import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openSyncRepository } from '../../../src/storage';
import type { BaselineInput, OperationIntent, RepositoryOptions, SyncRepository } from '../../../src/storage';
import type { BindingRecord, FileSnapshot, Result, SaveEvidence } from '../../../src/shared/contracts';
import type { LocalDirectoryHandle } from '../../../src/adapters/local';
import { createLocalAdapter } from '../../../src/adapters/local';
import { FakeDirectory } from '../../unit/local/fakes';
import { sha256Bytes } from '../../../src/workers';

function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`); return result.value; }
function snapshot(text: string, path = 'main.tex'): FileSnapshot { const bytes = new TextEncoder().encode(text); return { path, bytes, size: bytes.length, lastModified: 1, sha256: sha256Bytes(bytes) }; }
function binding(id = 'binding'): BindingRecord { return { id, project: { origin: 'https://www.overleaf.com', projectId: 'project-id', title: 'project' }, localRootName: 'project', mode: 'strict', contentPolicy: 'utf8-lf', ignore: { useDefaults: true, rules: [] }, binaryFallback: 'ask', createdAt: 1 }; }
// Plain handles test IDB persistence only. Native FSA structured clone is deliberately not claimed.
const persistedFakeRoot = { name: 'project', kind: 'directory' } as LocalDirectoryHandle;
const repositories: SyncRepository[] = [];
afterEach(() => { for (const repo of repositories.splice(0)) repo.close(); vi.restoreAllMocks(); });
async function setup(options: RepositoryOptions = {}) {
  const name = `storage-test-${crypto.randomUUID()}`;
  const repo = value(await openSyncRepository({ name, ...options })); repositories.push(repo);
  value(await repo.createVerifiedBinding({ binding: binding(), rootHandle: persistedFakeRoot,
    baselines: [{ snapshot: snapshot('old'), kind: 'text', logicalText: 'old', localLineEnding: 'lf', remoteHash: snapshot('old').sha256 }], verification: { verifiedAt: 1, scopeFingerprint: 'main.tex|old' } }));
  return { repo, name };
}
function intent(id = 'op', before = 'old', target = 'new'): OperationIntent { return { id, bindingId: 'binding', path: 'main.tex', kind: 'text', ownerEpoch: 'epoch', localBeforeHash: snapshot(before).sha256, remoteBeforeHash: snapshot(before).sha256, targetBytes: snapshot(target).bytes, logicalText: target, localLineEnding: 'lf' }; }
const evidence = (id = 'op'): SaveEvidence => ({ operationId: id, state: 'confirmed', revision: 'verified-server-revision', description: 'Fixture server acknowledgement correlated with operation and content' });
async function complete(repo: SyncRepository, op = intent(), before = 'old', after = 'new') {
  value(await repo.beginOperation(op)); value(await repo.saveBackup(op.id, op.ownerEpoch, snapshot(before)));
  value(await repo.markRemoteSubmitted(op.id, op.ownerEpoch));
  value(await repo.recordRemoteConfirmation(op.id, op.ownerEpoch, evidence(op.id), snapshot(after).sha256));
  value(await repo.recordLocalWritten(op.id, op.ownerEpoch, snapshot(after)));
  value(await repo.verifyOperation(op.id, op.ownerEpoch, snapshot(after), snapshot(after).sha256));
  return value(await repo.commitOperation(op.id, op.ownerEpoch));
}

describe('atomic verified bindings and content persistence', () => {
  it('requires a verified root and persists full content through reopen', async () => {
    const { repo, name } = await setup(); repo.close();
    const reopened = value(await openSyncRepository({ name })); repositories.push(reopened);
    expect(value(await reopened.getBinding('binding')).rootHandle.name).toBe('project');
    expect(value(await reopened.readBaseline('binding', 'main.tex')).bytes).toEqual(snapshot('old').bytes);
    expect(value(await reopened.listRecoverableOperations())).toEqual([]);
  });
  it('keeps empty/new databases disconnected and detects missing bindings/baselines', async () => {
    const repo = value(await openSyncRepository({ name: crypto.randomUUID() })); repositories.push(repo);
    expect(value(await repo.listBindings())).toEqual([]);
    expect(await repo.readBaseline('missing', 'main.tex')).toMatchObject({ ok: false, error: { code: 'baseline-missing' } });
    expect(await repo.getBinding('missing')).toMatchObject({ ok: false, error: { code: 'binding-missing' } });
    expect(await repo.beginOperation(intent())).toMatchObject({ ok: false, error: { code: 'binding-missing' } });
  });
  it.each(['root', 'hash', 'text', 'path', 'verification', 'duplicate', 'ancestor'] as const)('does not leave a partial binding on invalid %s input', async (failure) => {
    const repo = value(await openSyncRepository({ name: crypto.randomUUID() })); repositories.push(repo);
    const bind = binding(); const root = { ...persistedFakeRoot }; const inputs: BaselineInput[] = [{ snapshot: snapshot('old'), kind: 'text', logicalText: 'old', localLineEnding: 'lf', remoteHash: snapshot('old').sha256 }];
    const verification = { verifiedAt: 1, scopeFingerprint: 'verified' };
    if (failure === 'root') root.name = 'other';
    if (failure === 'hash') inputs[0]!.remoteHash = snapshot('different').sha256;
    if (failure === 'text') inputs[0]!.logicalText = 'wrong';
    if (failure === 'path') inputs[0]!.snapshot.path = '../escape';
    if (failure === 'verification') verification.verifiedAt = 0;
    if (failure === 'duplicate') inputs.push(inputs[0]!);
    if (failure === 'ancestor') inputs.push({ ...inputs[0]!, snapshot: snapshot('old', 'main.tex/child') });
    expect((await repo.createVerifiedBinding({ binding: bind, rootHandle: root, baselines: inputs, verification })).ok).toBe(false);
    expect(value(await repo.listBindings())).toEqual([]);
    expect((await repo.listBaselines('binding')).ok).toBe(false);
  });
  it('allows only root-name flexibility and preserves CRLF raw baselines plus LF logical content', async () => {
    const repo = value(await openSyncRepository({ name: crypto.randomUUID() })); repositories.push(repo);
    const bind = binding(); bind.mode = 'root-name-flexible'; bind.localRootName = 'local-name';
    value(await repo.createVerifiedBinding({ binding: bind, rootHandle: { name: 'local-name', kind: 'directory' } as LocalDirectoryHandle,
      baselines: [{ snapshot: snapshot('a\r\nb'), kind: 'text', logicalText: 'a\nb', localLineEnding: 'crlf', remoteHash: snapshot('a\nb').sha256 }], verification: { verifiedAt: 1, scopeFingerprint: 'scope' } }));
    const baseline = value(await repo.readBaseline('binding', 'main.tex'));
    expect(baseline.bytes).toEqual(snapshot('a\r\nb').bytes); expect(baseline.baseline.logicalText).toBe('a\nb');
  });
  it('treats non-persistable handles as failure and rolls back baseline writes', async () => {
    const repo = value(await openSyncRepository({ name: crypto.randomUUID() })); repositories.push(repo);
    const root = { ...persistedFakeRoot, fn: () => {} };
    expect(await repo.createVerifiedBinding({ binding: binding(), rootHandle: root, baselines: [{ snapshot: snapshot('old'), kind: 'binary', remoteHash: snapshot('old').sha256 }], verification: { verifiedAt: 1, scopeFingerprint: 'scope' } })).toMatchObject({ ok: false, error: { code: 'handle-not-persistable' } });
    expect(value(await repo.listBindings())).toEqual([]); expect((await repo.listBaselines('binding')).ok).toBe(false);
  });
  it('rejects sharing the same restored root with another project', async () => {
    const { repo } = await setup(); const bind = binding('second'); bind.project.projectId = 'other';
    const root = Object.create({ async isSameEntry() { return true; } }) as LocalDirectoryHandle; Object.assign(root, persistedFakeRoot);
    expect(await repo.createVerifiedBinding({ binding: bind, rootHandle: root, baselines: [], verification: { verifiedAt: 1, scopeFingerprint: 'scope' } })).toMatchObject({ ok: false, error: { code: 'root-overlap' } });
    expect(value(await repo.listBindings())).toHaveLength(1);
  });
  it('detects corrupted stored content rather than returning a false valid baseline', async () => {
    const { repo, name } = await setup(); const db = await openDB(name);
    await db.put('contents', { hash: snapshot('old').sha256, bytes: snapshot('bad').bytes, size: 3 }); db.close();
    expect(await repo.readBaseline('binding', 'main.tex')).toMatchObject({ ok: false, error: { code: 'content-corrupt' } });
    expect(await repo.beginOperation(intent())).toMatchObject({ ok: false, error: { code: 'content-corrupt' } });
    expect(value(await repo.listRecoverableOperations())).toEqual([]);
  });
  it('stops on an unknown future schema and preserves the database', async () => {
    const name = crypto.randomUUID(); const future = await openDB(name, 2, { upgrade(db) { db.createObjectStore('future'); } }); future.close();
    expect((await openSyncRepository({ name })).ok).toBe(false);
    const preserved = await openDB(name); expect(preserved.version).toBe(2); expect(preserved.objectStoreNames.contains('future')).toBe(true); preserved.close();
  });
  it('stops on a damaged v1 schema and preserves the original store', async () => {
    const name = crypto.randomUUID(); const damaged = await openDB(name, 1, { upgrade(db) { db.createObjectStore('old-data'); } }); damaged.close();
    expect(await openSyncRepository({ name })).toMatchObject({ ok: false, error: { code: 'schema-corrupt' } });
    const preserved = await openDB(name); expect(preserved.objectStoreNames.contains('old-data')).toBe(true); preserved.close();
  });
  it('rejects collisions in implicit ancestor directories even if the full file names differ', async () => {
    const repo = value(await openSyncRepository({ name: crypto.randomUUID() })); repositories.push(repo);
    expect(await repo.createVerifiedBinding({ binding: binding(), rootHandle: persistedFakeRoot,
      baselines: ['A/one', 'a/two'].map((path) => ({ snapshot: snapshot('data', path), kind: 'binary' as const, remoteHash: snapshot('data').sha256 })),
      verification: { verifiedAt: 1, scopeFingerprint: 'scope' } })).toMatchObject({ ok: false, error: { code: 'path-collision' } });
    expect(value(await repo.listBindings())).toEqual([]);
  });
});

describe('operation journal enforces confirmation and deduplication', () => {
  it('persists intention before side effects, deduplicates events, and advances baseline only after both confirmations', async () => {
    const { repo } = await setup(); value(await repo.beginOperation(intent()));
    expect(await repo.commitOperation('op', 'epoch')).toMatchObject({ ok: false, error: { code: 'confirmation-required' } });
    expect(value(await repo.readBaseline('binding', 'main.tex')).bytes).toEqual(snapshot('old').bytes);
    const result = await complete(repo); expect(result.contentHash).toBe(snapshot('new').sha256);
    expect(value(await repo.beginOperation(intent())).phase).toBe('committed');
    expect(value(await repo.commitOperation('op', 'epoch')).contentHash).toBe(result.contentHash);
    expect(value(await repo.listRecoverableOperations())).toEqual([]); expect(value(await repo.listBackups('binding'))).toHaveLength(1);
  });
  it('never permits skipping backup, submission correlation, or local verification', async () => {
    const { repo } = await setup(); value(await repo.beginOperation(intent()));
    expect((await repo.markRemoteSubmitted('op', 'epoch')).ok).toBe(false);
    expect((await repo.recordRemoteConfirmation('op', 'epoch', evidence(), snapshot('new').sha256)).ok).toBe(false);
    value(await repo.saveBackup('op', 'epoch', snapshot('old')));
    for (const badEvidence of [{ ...evidence(), state: 'unconfirmed' as const }, evidence('wrong')]) {
      expect(await repo.recordRemoteConfirmation('op', 'epoch', badEvidence, snapshot('new').sha256)).toMatchObject({ ok: false, error: { code: 'confirmation-required' } });
    }
    expect((await repo.verifyOperation('op', 'epoch', snapshot('new'), snapshot('new').sha256)).ok).toBe(false);
    expect((await repo.recordLocalWritten('op', 'epoch', snapshot('new'))).ok).toBe(false);
    value(await repo.recordRemoteConfirmation('op', 'epoch', evidence(), snapshot('new').sha256));
    value(await repo.recordLocalWritten('op', 'epoch', snapshot('new')));
    expect(await repo.verifyOperation('op', 'epoch', snapshot('user'), snapshot('new').sha256)).toMatchObject({ ok: false, error: { code: 'verification-mismatch' } });
    expect((await repo.commitOperation('op', 'epoch')).ok).toBe(false);
  });
  it('keeps ambiguous submissions pending through restart without resetting phase or replaying', async () => {
    const { repo, name } = await setup(); value(await repo.beginOperation(intent())); value(await repo.saveBackup('op', 'epoch', snapshot('old')));
    value(await repo.markRemoteSubmitted('op', 'epoch')); value(await repo.stopOperation('op', 'epoch', 'unconfirmed')); repo.close();
    const reopened = value(await openSyncRepository({ name })); repositories.push(reopened);
    expect(value(await reopened.listRecoverableOperations())[0]!.phase).toBe('unconfirmed');
    expect(value(await reopened.beginOperation(intent())).phase).toBe('unconfirmed');
    expect((await reopened.markRemoteSubmitted('op', 'epoch')).ok).toBe(false);
    expect((await reopened.commitOperation('op', 'epoch')).ok).toBe(false);
    expect(value(await reopened.readBaseline('binding', 'main.tex')).bytes).toEqual(snapshot('old').bytes);
    value(await reopened.recordRemoteConfirmation('op', 'epoch', evidence(), snapshot('new').sha256));
    value(await reopened.recordLocalWritten('op', 'epoch', snapshot('new')));
    value(await reopened.verifyOperation('op', 'epoch', snapshot('new'), snapshot('new').sha256));
    value(await reopened.commitOperation('op', 'epoch'));
    expect(value(await reopened.listRecoverableOperations())).toEqual([]);
  });
  it('cannot release an ambiguous operation by disguising it as paused then failed', async () => {
    const { repo } = await setup(); value(await repo.beginOperation(intent())); value(await repo.saveBackup('op', 'epoch', snapshot('old'))); value(await repo.markRemoteSubmitted('op', 'epoch'));
    value(await repo.stopOperation('op', 'epoch', 'paused'));
    expect(await repo.stopOperation('op', 'epoch', 'failed')).toMatchObject({ ok: false, error: { code: 'confirmation-required' } });
    expect(await repo.beginOperation(intent('another'))).toMatchObject({ ok: false, error: { code: 'operation-in-progress' } });
    value(await repo.recordRemoteConfirmation('op', 'epoch', evidence(), snapshot('new').sha256));
    expect(value(await repo.listRecoverableOperations())[0]!.phase).toBe('remote-confirmed');
  });
  it('rejects reused IDs, stale owners, concurrent file tasks, and unsafe paths', async () => {
    const { repo } = await setup(); value(await repo.beginOperation(intent()));
    expect(await repo.beginOperation(intent('op', 'old', 'different'))).toMatchObject({ ok: false, error: { code: 'operation-id-reused' } });
    expect(await repo.beginOperation(intent('other'))).toMatchObject({ ok: false, error: { code: 'operation-in-progress' } });
    expect(await repo.saveBackup('op', 'stale', snapshot('old'))).toMatchObject({ ok: false, error: { code: 'stale-owner' } });
    expect((await repo.beginOperation({ ...intent(), path: '../bad' })).ok).toBe(false);
  });
  it('serializes concurrent duplicate intents and conflicting file intents across repository connections', async () => {
    const { repo, name } = await setup(); const second = value(await openSyncRepository({ name })); repositories.push(second);
    const duplicates = await Promise.all([repo.beginOperation(intent()), second.beginOperation(intent())]); expect(duplicates.every((item) => item.ok)).toBe(true);
    expect(value(await second.listRecoverableOperations())).toHaveLength(1);
    expect((await second.beginOperation(intent('different'))).ok).toBe(false);
  });
  it('checks backup identity and protects each side independently when old versions differ', async () => {
    const { repo } = await setup(); const op = intent(); op.remoteBeforeHash = snapshot('remote').sha256; value(await repo.beginOperation(op));
    expect(await repo.saveBackup('op', 'epoch', snapshot('wrong'))).toMatchObject({ ok: false, error: { code: 'backup-mismatch' } });
    value(await repo.saveBackup('op', 'epoch', snapshot('old')));
    expect(await repo.markRemoteSubmitted('op', 'epoch')).toMatchObject({ ok: false, error: { code: 'backup-required' } });
    value(await repo.saveBackup('op', 'epoch', snapshot('remote'), 'remote')); value(await repo.markRemoteSubmitted('op', 'epoch'));
  });
  it('stops if a durable backup loses its content before a side effect', async () => {
    const { repo, name } = await setup(); value(await repo.beginOperation(intent())); value(await repo.saveBackup('op', 'epoch', snapshot('old')));
    const db = await openDB(name); await db.delete('contents', snapshot('old').sha256); db.close();
    expect(await repo.markRemoteSubmitted('op', 'epoch')).toMatchObject({ ok: false, error: { code: 'content-corrupt' } });
    expect(await repo.saveBackup('op', 'epoch', snapshot('old'))).toMatchObject({ ok: false, error: { code: 'content-corrupt' } });
  });
  it('refuses commit if the target content was corrupted after verification', async () => {
    const { repo, name } = await setup(); value(await repo.beginOperation(intent())); value(await repo.saveBackup('op', 'epoch', snapshot('old')));
    value(await repo.recordRemoteConfirmation('op', 'epoch', evidence(), snapshot('new').sha256)); value(await repo.recordLocalWritten('op', 'epoch', snapshot('new')));
    value(await repo.verifyOperation('op', 'epoch', snapshot('new'), snapshot('new').sha256));
    const db = await openDB(name); await db.put('contents', { hash: snapshot('new').sha256, bytes: snapshot('bad').bytes, size: 3 }); db.close();
    expect(await repo.commitOperation('op', 'epoch')).toMatchObject({ ok: false, error: { code: 'content-corrupt' } });
    expect(value(await repo.readBaseline('binding', 'main.tex')).bytes).toEqual(snapshot('old').bytes);
  });
});

describe('backup capacity and checked-write integration', () => {
  it('rolls back the journal and file write when backup capacity is exhausted', async () => {
    const { repo } = await setup({ backupLimitBytes: 2 }); value(await repo.beginOperation(intent()));
    const root = new FakeDirectory(); const file = root.file('main.tex', 'old'); const adapter = createLocalAdapter(root);
    const expected = value(await adapter.readFile('main.tex'));
    const result = await adapter.writeFileChecked({ path: 'main.tex', expected, bytes: snapshot('new').bytes, operationId: 'op', backup: (captured, id) => repo.saveBackup(id, 'epoch', captured) });
    expect(result).toMatchObject({ ok: false, error: { code: 'backup-capacity' } }); expect(file.writes).toBe(0);
    expect(value(await repo.listRecoverableOperations())[0]!.phase).toBe('planned'); expect(value(await repo.listBackups('binding'))).toEqual([]);
    adapter.dispose();
  });
  it('preserves the exact backup for export and deduplicates repeated backup events at capacity', async () => {
    const { repo } = await setup({ backupLimitBytes: 3 }); value(await repo.beginOperation(intent()));
    const first = value(await repo.saveBackup('op', 'epoch', snapshot('old'))); const second = value(await repo.saveBackup('op', 'epoch', snapshot('old')));
    expect(first).toEqual(second); expect(value(await repo.exportBackup(first.backupId)).bytes).toEqual(snapshot('old').bytes); expect(value(await repo.listBackups('binding'))).toHaveLength(1);
  });
  it('captures advisory quota failure before a backup transaction and leaves the intent planned', async () => {
    const { repo } = await setup({ estimateStorage: async () => ({ usage: 9, quota: 10 }) }); value(await repo.beginOperation(intent()));
    expect(await repo.saveBackup('op', 'epoch', snapshot('old'))).toMatchObject({ ok: false, error: { code: 'quota-exceeded' } });
    expect(value(await repo.listBackups('binding'))).toEqual([]); expect(value(await repo.listRecoverableOperations())[0]!.phase).toBe('planned');
  });
  it('does not reject an already durable duplicate backup when the advisory quota later fills', async () => {
    let usage = 0; const { repo } = await setup({ estimateStorage: async () => ({ usage, quota: 10 }) }); value(await repo.beginOperation(intent()));
    const receipt = value(await repo.saveBackup('op', 'epoch', snapshot('old'))); usage = 10;
    expect(value(await repo.saveBackup('op', 'epoch', snapshot('old')))).toEqual(receipt);
  });
  it('aborts the whole backup transaction on an actual IDB QuotaExceededError', async () => {
    const { repo } = await setup(); value(await repo.beginOperation(intent()));
    const original = IDBObjectStore.prototype.add;
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, item: unknown, key?: IDBValidKey) {
      if (this.name === 'backups') throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return original.call(this, item, key);
    });
    expect(await repo.saveBackup('op', 'epoch', snapshot('old'))).toMatchObject({ ok: false, error: { code: 'quota-exceeded' } });
    expect(value(await repo.listBackups('binding'))).toEqual([]); expect(value(await repo.listRecoverableOperations())[0]!.phase).toBe('planned');
    expect(value(await repo.readBaseline('binding', 'main.tex')).bytes).toEqual(snapshot('old').bytes);
  });
  it('prunes completed historical versions without pruning backups referenced by pending tasks', async () => {
    let tick = 0; const { repo } = await setup({ completedVersionsPerFile: 1, now: () => ++tick });
    await complete(repo, intent('one', 'old', 'new'), 'old', 'new'); await complete(repo, intent('two', 'new', 'next'), 'new', 'next');
    value(await repo.beginOperation(intent('pending', 'next', 'last'))); const pendingBackup = value(await repo.saveBackup('pending', 'epoch', snapshot('next')));
    // The second commit already enforces the completed-operation retention limit.
    expect(value(await repo.pruneCompletedBackups('binding'))).toBe(0);
    expect(value(await repo.listBackups('binding'))).toHaveLength(2); expect(value(await repo.exportBackup(pendingBackup.backupId)).bytes).toEqual(snapshot('next').bytes);
    expect(value(await repo.readBaseline('binding', 'main.tex')).bytes).toEqual(snapshot('next').bytes);
    expect(await repo.commitOperation('one', 'epoch')).toMatchObject({ ok: false, error: { code: 'operation-superseded' } });
  });
});

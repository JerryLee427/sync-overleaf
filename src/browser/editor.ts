import { bufferedOpsEvidence, bufferedOpsSafe, historyEvidence, historySafe, projectIdentitySafe, reviewContextEvidence, reviewProviderDiagnostics, type Flags, type ReviewProviderDiagnostics } from './checks';
import type { EditorView, ViewPlugin } from '@codemirror/view';
import { validateTextChanges } from '../page-bridge/controller';
import {
  objectId,
  project,
  samePage,
  validPage,
  type Page,
  type EditorRequest,
  type RemoteFile,
  safeTex,
  sameFile,
  clean,
  CLOUD,
} from './protocol';

interface Model {
  doc_id: string;
  cm6?: { view: EditorView };
  getSnapshot(): string;
  getTrackingChanges(): boolean;
  getPendingOp(): unknown;
  getInflightOp(): unknown;
  connected: boolean;
  joined: boolean;
  ranges?: { comments: unknown[]; changes: unknown[] };
  track_changes_as?: string | null;
  isHistoryOT?(): boolean;
}
interface Folder {
  _id?: string;
  name: string;
  docs: { _id: string; name: string }[];
  fileRefs?: { _id: string; name: string; hash?: string; size?: number }[];
  folders: Folder[];
}
interface Context {
  openDocWithId?: (id: string) => Promise<unknown>;
  projectId?: string;
  currentDocumentId?: string;
  currentDocument?: Model;
  openDocName?: string;
  write?: boolean;
  permissions?: { write?: boolean; trackedWrite?: boolean };
  permissionsLevel?: string;
  trackedWrite?: boolean;
  fileTreeFromHistory?: boolean;
  trackChanges?: boolean;
  wantTrackChanges?: boolean;
  reviewContextVerified?: boolean;
  reviewContextConflict?: boolean;
  reviewDiagnostics?: ReviewProviderDiagnostics;
  showVisual?: boolean;
  opening?: boolean;
  errorState?: boolean;
  isConnected?: boolean;
  fileTreeData?: Folder;
  fileTreeReadOnly?: boolean;
}
interface Fiber {
  return?: Fiber;
  alternate?: Fiber;
  child?: Fiber;
  sibling?: Fiber;
  stateNode?: { current?: Fiber };
  memoizedProps?: { value?: Context };
  tag: number;
}

// Upstream React providers expose the *attached* document, permissions and
// review state separately from the unstable editor store. Read only the
// committed ancestor providers. Never mutate React, the socket or ShareJS.
function contextFor(dom: HTMLElement): Context {
  for (let el: HTMLElement | null = dom; el; el = el.parentElement) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    if (!key) continue;
    const chain: Fiber[] = [];
    let f = Reflect.get(el, key) as Fiber | undefined;
    while (f && chain.length < 500) {
      chain.push(f);
      f = f.return;
    }
    const root = chain.at(-1);
    if (!root || root.tag !== 3) return {};
    const live = root.stateNode?.current;
    if (!live || (live !== root && live !== root.alternate)) return {};
    const result: Context = {};
    const reviewProviders: unknown[] = [];
    // Memoized subtrees may be shared between the two branches. Resolve
    // each parent from the committed root instead of assuming all alternates exist.
    let current = live;
    const committed: Fiber[] = [];
    for (const node of chain.reverse().slice(1)) {
      let child: Fiber | undefined = current.child;
      while (child && child !== node && child !== node.alternate) child = child.sibling;
      if (!child) return {};
      current = child;
      committed.push(child);
    }
    for (const provider of committed.reverse()) {
      if (provider?.tag !== 10) continue;
      const val = provider.memoizedProps?.value;
      if (!val || typeof val !== 'object') continue;
      reviewProviders.push(val);
      for (const k of [
        'openDocWithId',
        'currentDocumentId',
        'currentDocument',
        'openDocName',
        'write',
        'permissions',
        'permissionsLevel',
        'trackedWrite',
        'fileTreeFromHistory',
        'showVisual',
        'opening',
        'errorState',
        'isConnected',
        'fileTreeData',
        'fileTreeReadOnly',
        'projectId',
      ] as const) {
        if (Object.hasOwn(val, k) && !Object.hasOwn(result, k)) Object.assign(result, { [k]: val[k] });
      }
    }
    const review = reviewContextEvidence(reviewProviders, location.origin === CLOUD);
    result.reviewDiagnostics = reviewProviderDiagnostics(reviewProviders);
    if (review.trackChanges !== null) result.trackChanges = review.trackChanges;
    if (review.wantTrackChanges !== null) result.wantTrackChanges = review.wantTrackChanges;
    result.reviewContextVerified = review.verified;
    result.reviewContextConflict = review.conflict;
    return result;
  }
  return {};
}
function treePath(root: Folder | undefined, id: string) {
  const paths: string[] = [];
  function walk(folder: Folder, prefix: string, depth: number) {
    if (depth > 64) throw Error();
    for (const doc of folder.docs) if (doc._id === id) paths.push(prefix + doc.name);
    for (const child of folder.folders) walk(child, prefix + child.name + '/', depth + 1);
  }
  if (root) walk(root, '', 0);
  return paths.length === 1 ? paths[0]! : '';
}

const initial = (() => {
  try {
    return project(location.href);
  } catch {
    return '';
  }
})();
const captured = new Map<EditorView, { epoch: string; generation: number }>();
const used = new Set<string>();
let opened = '';
if (initial)
  window.addEventListener('doc:after-opened', (event) => {
    const detail = (event as CustomEvent).detail;
    const prior = opened;
    opened = objectId(detail?.docId) ? detail.docId : '';
    if (!opened || prior !== opened || detail?.isNewDoc !== false)
      for (const e of captured.values()) e.epoch = crypto.randomUUID();
  });
if (initial)
  window.addEventListener('UNSTABLE_editor:extensions', (event) => {
    const { CodeMirror, extensions } = (event as CustomEvent).detail ?? {};
    if (!Array.isArray(extensions) || typeof CodeMirror?.ViewPlugin?.define !== 'function') return;
    const plugin = CodeMirror.ViewPlugin as typeof ViewPlugin;
    extensions.push(
      plugin.define((view) => {
        const entry = { epoch: crypto.randomUUID() as string, generation: 0 };
        captured.set(view, entry);
        return {
          update(change) {
            if (change.docChanged) entry.generation++;
          },
          destroy() {
            if (captured.get(view) === entry) captured.delete(view);
          },
        };
      }),
    );
  });
const weakEpoch = new WeakMap<object, string>();
function identify() {
  if (project(location.href) !== initial) throw Error();
  const get = (key: string) => {
    try {
      return Reflect.get(window, 'overleaf')?.unstable?.store?.get('editor.' + key);
    } catch {
      return undefined;
    }
  };
  const stored = get('view') as EditorView | undefined;
  const candidates = [...captured.keys()].filter((v) => v.dom.isConnected);
  const nodes = document.querySelectorAll<HTMLElement>('.cm-editor .cm-content');
  const domView =
    nodes.length === 1
      ? ((Reflect.get(nodes[0]!, 'cmTile')?.root?.view ??
          Reflect.get(nodes[0]!, 'cmView')?.view ??
          Reflect.get(nodes[0]!, 'cmView')?.rootView?.view) as EditorView | undefined)
      : undefined;
  const view = stored ?? (candidates.length === 1 ? candidates[0] : domView);
  if (
    !view?.dom?.isConnected ||
    !view.contentDOM?.matches('.cm-content') ||
    !view.dom.getClientRects().length
  )
    throw Error();
  const entry = captured.get(view);
  if (!weakEpoch.has(view.state.doc)) weakEpoch.set(view.state.doc, crypto.randomUUID());
  let ctx: Context = {};
  try {
    ctx = contextFor(view.dom);
  } catch {
    /* unsupported build, preview only */
  }
  const model = ctx.currentDocument;
  const ot = historyEvidence(model);
  const id = get('open_doc_id') ?? ctx.currentDocumentId ?? opened;
  const name = get('open_doc_name') ?? ctx.openDocName;
  const documentId = objectId(id) ? id : '';
  let path = '';
  try {
    path = treePath(ctx.fileTreeData, documentId);
  } catch {
    /* preview only */
  }
  const text = view.state.doc.toString();
  const meta = document
    .querySelector<HTMLMetaElement>('meta[name="ol-project_id"]')
    ?.content.replace(/^"|"$/g, '');
  const bool = (x: unknown) => (typeof x === 'boolean' ? x : null);
  const probe = (fn: () => boolean) => {
    try {
      return bool(fn());
    } catch {
      return null;
    }
  };
  const matches = (x: unknown, y: unknown) => (x == null || x === '' ? null : x === y);
  const level = ctx.permissionsLevel;
  const visual = get('showVisual');
  const ranges = model?.ranges;
  const canWrite = level == null ? null : level === 'owner' || level === 'readAndWrite';
  const evidence = [bool(ctx.write), bool(ctx.permissions?.write), canWrite];
  const source = [bool(ctx.showVisual), bool(visual)];
  const flags: Flags = {
    singleEditor: nodes.length === 1 && candidates.length <= 1,
    viewPlugin: !!entry,
    storeViewMatches: matches(stored, view),
    domViewMatches: matches(domView, view),
    metaProjectMatches: matches(meta, initial),
    contextProjectMatches: matches(ctx.projectId, initial),
    storeIdMatches: matches(get('open_doc_id'), model?.doc_id),
    openedIdMatches: matches(opened, documentId),
    contextIdMatches: matches(ctx.currentDocumentId, documentId),
    contextNameMatches: matches(ctx.openDocName, name),
    treeMatches: !!(documentId && path && name && path.split('/').pop() === name),
    modelIdMatches: matches(model?.doc_id, documentId),
    attachedView: matches(model?.cm6?.view, view),
    snapshotMatches: probe(() => model!.getSnapshot() === text),
    opening: bool(ctx.opening),
    errorState: bool(ctx.errorState),
    fileTreeFromHistory: bool(ctx.fileTreeFromHistory),
    online: bool(navigator.onLine),
    isConnected: bool(ctx.isConnected),
    connected: bool(model?.connected),
    joined: bool(model?.joined),
    getPendingOp: probe(() => !!model!.getPendingOp()),
    getInflightOp: probe(() => !!model!.getInflightOp()),
    hasBufferedOps: bufferedOpsEvidence(model),
    showVisual: bool(ctx.showVisual),
    'store.showVisual': bool(visual),
    composing: bool(view.composing),
    readOnly: bool(view.state.readOnly),
    isContentEditable: bool(view.contentDOM.isContentEditable),
    fileTreeReadOnly: bool(ctx.fileTreeReadOnly),
    write: bool(ctx.write),
    'permissions.write': bool(ctx.permissions?.write),
    trackedWrite: bool(ctx.trackedWrite),
    'permissions.trackedWrite': bool(ctx.permissions?.trackedWrite),
    'permissionsLevel.write': canWrite,
    'permissionsLevel.readOnly': level == null ? null : level === 'readOnly',
    'permissionsLevel.known':
      level == null ? null : ['owner', 'readAndWrite', 'readOnly', 'review'].includes(level),
    'permissionsLevel.review': level == null ? null : level === 'review',
    sourceConfirmed: source.includes(false) && !source.includes(true),
    writeConfirmed: evidence.includes(true) && !evidence.includes(false),
    trackChanges: bool(ctx.trackChanges),
    wantTrackChanges: bool(ctx.wantTrackChanges),
    reviewContextVerified: bool(ctx.reviewContextVerified),
    reviewContextConflict: bool(ctx.reviewContextConflict),
    reviewPairPresent: ctx.reviewDiagnostics?.reviewPairPresent ?? null,
    reviewPairMultiple: ctx.reviewDiagnostics?.reviewPairMultiple ?? null,
    reviewPairDisagree: ctx.reviewDiagnostics?.reviewPairDisagree ?? null,
    reviewPairBothFalse: ctx.reviewDiagnostics?.reviewPairBothFalse ?? null,
    reviewPairHasTrue: ctx.reviewDiagnostics?.reviewPairHasTrue ?? null,
    reviewPairBothSetters: ctx.reviewDiagnostics?.reviewPairBothSetters ?? null,
    reviewPairOnlyTrackSetter: ctx.reviewDiagnostics?.reviewPairOnlyTrackSetter ?? null,
    reviewPairOnlyWantSetter: ctx.reviewDiagnostics?.reviewPairOnlyWantSetter ?? null,
    reviewPairNoSetters: ctx.reviewDiagnostics?.reviewPairNoSetters ?? null,
    reviewSetterOnlyTrack: ctx.reviewDiagnostics?.reviewSetterOnlyTrack ?? null,
    reviewSetterOnlyWant: ctx.reviewDiagnostics?.reviewSetterOnlyWant ?? null,
    reviewSetterOnlyBoth: ctx.reviewDiagnostics?.reviewSetterOnlyBoth ?? null,
    reviewExtraSetterOnly: ctx.reviewDiagnostics?.reviewExtraSetterOnly ?? null,
    reviewAnyTrackTrue: ctx.reviewDiagnostics?.reviewAnyTrackTrue ?? null,
    reviewAnyWantTrue: ctx.reviewDiagnostics?.reviewAnyWantTrue ?? null,
    reviewProbeUnknown: ctx.reviewDiagnostics?.reviewProbeUnknown ?? null,
    getTrackingChanges: probe(() => model!.getTrackingChanges()),
    track_changes_as: model && 'track_changes_as' in model ? !!model.track_changes_as : null,
    historyOT: ot.history,
    historyOTConflict: ot.conflict,
    ranges: !!ranges,
    'ranges.comments': Array.isArray(ranges?.comments) ? ranges.comments.length > 0 : null,
    'ranges.changes': Array.isArray(ranges?.changes) ? ranges.changes.length > 0 : null,
    reviewSafe: false,
    pull: false,
    push: false,
  };
  const f = flags;
  f.reviewSafe =
    f.reviewContextConflict === false &&
    f.trackChanges === false &&
    f.wantTrackChanges === false &&
    f.getTrackingChanges === false &&
    !f.track_changes_as &&
    historySafe(ot, location.origin === CLOUD) &&
    f['ranges.comments'] === false &&
    f['ranges.changes'] === false &&
    !f['permissionsLevel.review'] &&
    !(f.write === false && f.trackedWrite) &&
    !(f['permissions.write'] === false && f['permissions.trackedWrite']);
  const common = () => {
    if (!f.singleEditor || f.domViewMatches === false || f.storeViewMatches === false)
      return '有多个编辑器或视图不一致';
    if (!f.viewPlugin) return '网页编辑器未就绪。请刷新当前项目页，并在 VS Code 重新连接';
    if (
      !projectIdentitySafe(f.metaProjectMatches, f.contextProjectMatches, location.origin === CLOUD) ||
      [
        f.openedIdMatches,
        f.storeIdMatches,
        f.contextIdMatches,
        f.contextNameMatches,
      ].includes(false) ||
      !f.treeMatches ||
      !f.modelIdMatches ||
      !f.attachedView ||
      !f.snapshotMatches ||
      f.opening ||
      f.fileTreeFromHistory
    )
      return '尚未核实当前文件树、文档 ID 与编辑器模型';
    if (
      !f.online ||
      !f.connected ||
      !f.joined ||
      f.isConnected === false ||
      f.errorState ||
      f.getPendingOp !== false ||
      f.getInflightOp !== false ||
      !bufferedOpsSafe(f.hasBufferedOps, location.origin === CLOUD)
    )
      return '协作连接异常或网页仍有待保存操作';
    if (f.composing !== false) return '请完成输入法组字';
    if (!f.sourceConfirmed) return '未确认源代码模式，请检查 showVisual';
    if (!f.reviewSafe) return '有修订、批注、审阅权限或无法确认审阅状态';
    return '';
  };
  const risk = common();
  f.pull = !risk;
  f.push =
    f.pull &&
    !!f.writeConfirmed &&
    f.readOnly === false &&
    f.isContentEditable === true &&
    !f.fileTreeReadOnly;
  const blocked = risk || (f.push ? '' : '未确认网页普通写权限或编辑器只读');
  const page: Page = {
    projectId: initial,
    documentId,
    path: path || name || '',
    text,
    blocked,
    pullOnly: f.pull && !f.push,
    editorEpoch: entry?.epoch ?? weakEpoch.get(view.state.doc)!,
    generation: entry?.generation ?? 0,
  };
  if (!validPage(page)) throw Error();
  return { view, page, flags, ctx };
}

// No page message listener or extension privileges. Invoked by document-targeted
// chrome.scripting only. All evidence from MAIN is rechecked outside the page.
export function editorAction(request: EditorRequest & { guard?: number }) {
  const { view, page, flags, ctx } = identify();
  if (request.guard !== undefined && request.guard !== interactions) throw Error();
  if (request.kind === 'read') return { ...page, flags };
  if (request.guard !== undefined && !catalog(ctx).files.some((f) => sameFile(f, page))) return 'stale';
  const { before, patch } = request;
  if (
    (request.guard !== undefined && request.guard !== interactions) ||
    page.blocked ||
    !samePage(before, page) ||
    patch.projectId !== initial ||
    patch.documentId !== page.documentId ||
    patch.editorEpoch !== page.editorEpoch ||
    patch.expectedGeneration !== page.generation ||
    used.has(patch.operationId) ||
    used.size >= 1000 ||
    !validateTextChanges(page.text, patch).ok
  )
    return 'stale';
  let target = page.text;
  for (const c of [...patch.changes].reverse())
    target = target.slice(0, c.from) + c.insert + target.slice(c.to);
  used.add(patch.operationId);
  try {
    view.dispatch({ changes: patch.changes.map(({ from, to, insert }) => ({ from, to, insert })) });
    return view.state.doc.toString() === target ? 'submitted' : 'uncertain';
  } catch {
    return 'uncertain';
  }
}
if (initial) Object.defineProperty(window, '__overleafSyncEditorV1', { value: editorAction });

// The committed file-tree provider is shared with text navigation. Do not
// infer an absent binary list from a partially rendered or historical tree.
export function assetCatalog() {
  const { page, ctx } = identify();
  if (!ctx.fileTreeData || ctx.fileTreeFromHistory || ctx.opening || ctx.errorState ||
      (ctx.projectId && ctx.projectId !== initial) || !objectId(ctx.fileTreeData._id)) throw Error();
  const files: { path: string; id: string; type: 'doc' | 'file'; hash: string; size?: number }[] = [];
  const folders: { path: string; id: string }[] = [];
  const all = new Set<string>();
  const ids = new Set<string>();
  function walk(folder: Folder, prefix: string, depth: number) {
    if (!Array.isArray(folder.fileRefs)) throw Error('网页未提供完整附件目录，请刷新项目页后重新检查。');
    if (depth > 64 || !Array.isArray(folder.docs) ||
        !Array.isArray(folder.folders) || !objectId(folder._id)) throw Error('网页文件目录无法核实。');
    if (ids.has(folder._id)) throw Error();
    ids.add(folder._id);
    if (prefix) folders.push({ path: prefix.slice(0, -1), id: folder._id });
    for (const [type, entries] of [['doc', folder.docs], ['file', folder.fileRefs]] as const) {
      for (const entry of entries) {
        const name = entry.name, id = entry._id, path = prefix + name;
        if (!objectId(id) || typeof name !== 'string' || !name || name === '.' || name === '..' ||
            /[\/\\\x00-\x1f\x7f:]/.test(name) || /[. ]$/.test(name) || /^\.git$/i.test(name)) throw Error();
        if (ids.has(id)) throw Error();
        ids.add(id);
        const key = path.normalize('NFC').toLowerCase();
        if (all.has(key)) throw Error();
        all.add(key);
        const f = entry as { hash?: unknown; size?: unknown };
        const hash = typeof f.hash === 'string' && /^[a-f0-9]{40,64}$/i.test(f.hash) ? f.hash : '';
        files.push({ path, id, type, hash, ...(typeof f.size === 'number' && Number.isSafeInteger(f.size) && f.size >= 0 ? { size: f.size } : {}) });
        if (files.length > 10000) throw Error();
      }
    }
    for (const child of folder.folders) {
      if (typeof child.name !== 'string' || !child.name || child.name === '.' || child.name === '..' ||
          /[\/\\\x00-\x1f\x7f:]/.test(child.name) || /[. ]$/.test(child.name) || /^\.git$/i.test(child.name)) throw Error();
      const path = prefix + child.name, key = path.normalize('NFC').toLowerCase();
      if (all.has(key)) throw Error();
      all.add(key);
      walk(child, path + '/', depth + 1);
    }
  }
  walk(ctx.fileTreeData, '', 0);
  return { projectId: initial, root: ctx.fileTreeData._id!, files, folders, writable: !page.blocked && ctx.fileTreeReadOnly !== true, page };
}
if (initial) Object.defineProperty(window, '__overleafSyncAssetCatalog', { value: assetCatalog });

// Programmatic focus and synthetic pointer/keyboard events are not user edits.
let interactions = 0,
  lastInput = '';
if (initial)
  for (const name of ['keydown', 'pointerdown', 'beforeinput', 'compositionstart', 'paste', 'drop']) {
    window.addEventListener(
      name,
      (event) => {
        if (event.isTrusted) {
          interactions++;
          lastInput = name;
        }
      },
      true,
    );
  }
export interface Attempt {
  result:
    | 'waiting'
    | 'ready'
    | 'input'
    | 'foreign'
    | 'reopen'
    | 'timeout'
    | 'before'
    | 'missing'
    | 'rejected'
    | 'wrongResult'
    | 'blocked';
  api: 'pending' | 'resolved' | 'rejected' | 'threw' | 'unused';
  target: number;
  foreign: number;
  newDoc: number;
  repeat: number;
  id: boolean;
  path: boolean;
  epoch: boolean;
  attached: boolean;
  stable: boolean;
  readable: boolean;
  input: string;
  duration: number;
  polls: number;
  flags?: Flags;
}
export type Navigation = { kind: 'list' } | { kind: 'open'; file: RemoteFile; before: Page; guard: number };
function catalog(ctx: Context) {
  if (
    !ctx.fileTreeData ||
    ctx.fileTreeFromHistory ||
    ctx.opening ||
    ctx.errorState ||
    (ctx.projectId && ctx.projectId !== initial)
  )
    throw Error();
  const files: RemoteFile[] = [];
  let excluded = 0;
  function walk(folder: Folder, prefix: string, depth: number, bad: boolean) {
    if (depth > 64 || !Array.isArray(folder.docs) || !Array.isArray(folder.folders)) throw Error();
    for (const d of folder.docs) {
      if (typeof d.name !== 'string' || !/\.(?:tex|bib|md|txt|cls)$/i.test(d.name)) continue;
      const path = prefix + d.name;
      if (bad || d.name.includes('/') || !safeTex(path) || !objectId(d._id)) {
        excluded++;
        continue;
      }
      files.push({ documentId: d._id, path });
      if (files.length > 10000) throw Error();
    }
    for (const child of folder.folders)
      walk(
        child,
        prefix + child.name + '/',
        depth + 1,
        bad || typeof child.name !== 'string' || child.name.includes('/'),
      );
  }
  walk(ctx.fileTreeData, '', 0, false);
  const unique = clean(files);
  return {
    files: unique,
    excluded: excluded + files.length - unique.length,
    guard: interactions,
    canOpen: typeof ctx.openDocWithId === 'function',
    projectId: initial,
  };
}
type Tree = ReturnType<typeof catalog>;
export async function navigate(req: Navigation): Promise<Tree & { attempt?: Attempt; epoch?: string }> {
  const original = identify();
  const { page, ctx } = original;
  const list = catalog(ctx);
  if (req.kind === 'list') return list;
  const start = performance.now(),
    deadline = start + 18000;
  const a: Attempt = {
    result: 'waiting',
    api: 'unused',
    target: 0,
    foreign: 0,
    newDoc: 0,
    repeat: 0,
    id: false,
    path: false,
    epoch: false,
    attached: false,
    stable: false,
    readable: false,
    input: '',
    duration: 0,
    polls: 0,
  };
  const finish = (result: Attempt['result'], tree = list, epoch = '') => {
    a.result = result;
    a.duration = Math.round(performance.now() - start);
    if (req.guard !== interactions) a.input = lastInput;
    return { ...tree, attempt: a, epoch };
  };
  if (req.guard !== interactions) return finish('input');
  if (
    !samePage(req.before, page) ||
    (page.blocked && !page.pullOnly) ||
    !list.files.some((f) => sameFile(f, req.file))
  )
    return finish('before');
  if (!ctx.openDocWithId) return finish('missing');
  const expected = req.file.documentId;
  const initialDoc = original.view.state.doc,
    initialPlugin = captured.get(original.view);
  let wrongResult = false,
    candidate: ReturnType<typeof identify> | undefined;
  let candidateAt = 0,
    candidateEvents = 0,
    reopened = false,
    leaving = false;
  const listener = (e: Event) => {
    const detail = (e as CustomEvent).detail;
    if (detail?.docId !== expected) {
      a.foreign++;
      return;
    }
    a.target++;
    if (detail.isNewDoc === false) a.repeat++;
    else {
      a.newDoc++;
      // Several notifications in one load are harmless. Once a new model
      // has settled, another new-document event invalidates that operation.
      if (candidate) reopened = true;
    }
  };
  window.addEventListener('doc:after-opened', listener);
  try {
    a.api = 'pending';
    try {
      // Call only once. CE can resolve or reject before React attaches CM.
      // A promise result by itself never proves a file is open.
      void Promise.resolve(ctx.openDocWithId(expected)).then(
        (value) => {
          a.api = 'resolved';
          if (value && typeof value === 'object' && '_id' in value && value._id !== expected)
            wrongResult = true;
        },
        () => {
          a.api = 'rejected';
        },
      );
    } catch {
      a.api = 'threw';
    }
    while (true) {
      a.polls++;
      let next: ReturnType<typeof identify> | undefined;
      try {
        next = identify();
      } catch {
        /* React may have temporarily unmounted CM. */
      }
      a.readable = !!next;
      if (next) {
        a.flags = next.flags;
        a.id = next.page.documentId === expected;
        a.path = next.page.path === req.file.path;
        a.epoch = next.page.editorEpoch !== page.editorEpoch;
        a.attached =
          next.view !== original.view ||
          captured.get(next.view) !== initialPlugin ||
          next.view.state.doc !== initialDoc ||
          next.ctx.currentDocument !== ctx.currentDocument;
        for (const id of [
          next.page.documentId,
          next.ctx.currentDocumentId,
          next.ctx.currentDocument?.doc_id,
        ]) {
          if (id && id !== page.documentId && id !== expected) leaving = true;
        }
        if (
          candidate &&
          (!a.id ||
            !a.path ||
            candidate.ctx.currentDocument !== next.ctx.currentDocument ||
            candidate.page.editorEpoch !== next.page.editorEpoch)
        )
          reopened = true;
      } else if (candidate) reopened = true;
      if (req.guard !== interactions) return finish('input');
      if (a.foreign || leaving) return finish('foreign');
      if (reopened) return finish('reopen');
      if (wrongResult) return finish('wrongResult');
      if (performance.now() >= deadline)
        return finish(['rejected', 'threw'].includes(a.api) ? 'rejected' : 'timeout');
      if (
        next &&
        a.target > 0 &&
        opened === expected &&
        a.id &&
        a.path &&
        a.epoch &&
        a.attached &&
        next.flags.snapshotMatches &&
        next.flags.attachedView &&
        next.flags.modelIdMatches &&
        next.flags.viewPlugin &&
        !next.flags.opening &&
        next.flags.treeMatches
      ) {
        if (!candidate || !samePage(next.page, candidate.page) || candidateEvents !== a.target) {
          candidate = next;
          candidateAt = performance.now();
          candidateEvents = a.target;
        } else if (performance.now() - candidateAt >= 140) {
          a.stable = true;
          if (!next.flags.pull) {
            if (!next.flags.reviewSafe || next.flags.fileTreeFromHistory || next.flags.composing)
              return finish('blocked');
          } else {
            try {
              const final = catalog(next.ctx);
              if (!final.files.some((f) => sameFile(f, req.file))) return finish('before');
              return finish('ready', final, next.page.editorEpoch);
            } catch {
              /* Wait until the tree also leaves its loading state. */
            }
          }
        }
      } else {
        candidateAt = performance.now();
        a.stable = false;
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  } finally {
    window.removeEventListener('doc:after-opened', listener);
  }
}
if (initial) Object.defineProperty(window, '__overleafSyncNavigation', { value: navigate });

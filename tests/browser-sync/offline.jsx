import { history, undo, redo } from '@codemirror/commands';
import React, { createContext, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { EditorState } from '@codemirror/state';

const params = new URLSearchParams(location.search);
const id = '222222222222222222222222',
  other = '333333333333333333333333';
const projectId = location.pathname.split('/')[2];
const official = location.origin === 'https://www.overleaf.com';
const permissionState = { write: true };
const permissionKeys = new Set(['write', 'trackedWrite', 'permissions', 'permissionsLevel', 'fileTreeReadOnly']);
// Keep the existing fixture controls while the React providers expose distinct
// editor and permission objects, as they do on the third-party deployment.
const state = new Proxy({
  id,
  // Editor properties describe active review state. Feature availability is
  // delivered by the separate provider below.
  trackChanges: false,
  wantTrackChanges: false, modelTrackingChanges: false, showVisual: false,
}, {
  get(target, key, receiver) {
    return permissionKeys.has(key) ? permissionState[key] : Reflect.get(target, key, receiver);
  },
  set(target, key, value, receiver) {
    if (permissionKeys.has(key)) { permissionState[key] = value; return true; }
    return Reflect.set(target, key, value, receiver);
  },
  deleteProperty(target, key) {
    return permissionKeys.has(key) ? Reflect.deleteProperty(permissionState, key) : Reflect.deleteProperty(target, key);
  },
});
if (official) {
  state.setTrackChanges = () => {};
  state.setWantTrackChanges = () => {};
} else {
  // Legacy third-party deployments expose only the intent setter.
  state.setWantTrackChanges = () => {};
}
const features = { trackChanges: true };
const initial = '标题 😀\n' + '正文\n'.repeat(2400) + '尾行\n';
const Editor = createContext(null),
  Permissions = createContext(null),
  Tree = createContext(null),
  Features = createContext(null);
function Source() {
  const container = useRef(null);
  useLayoutEffect(() => {
    const extensions = [history()];
    window.dispatchEvent(new CustomEvent('doc:after-opened', { detail: { docId: id, isNewDoc: true } }));
    if (!params.has('legacy'))
      window.dispatchEvent(
        new CustomEvent('UNSTABLE_editor:extensions', {
          detail: { CodeMirror: { ViewPlugin, EditorView }, extensions },
        }),
      );
    const log = [];
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const changes = [];
          update.changes.iterChanges((from, to, a, b, insert) =>
            changes.push({ from, to, insert: insert.toString() }),
          );
          log.push(changes);
          void window.submitToFixture(update.state.doc.toString(), state.id);
        }
      }),
    );
    const make = (doc) => EditorState.create({ doc, extensions });
    const view = new EditorView({ state: make(initial), parent: container.current });
    const model = {
      cm6: { view },
      doc_id: id,
      connected: true,
      joined: true,
      ranges: { comments: [], changes: [] },
      getSnapshot: () => view.state.doc.toString(),
      getTrackingChanges: () => state.modelTrackingChanges,
      getPendingOp: () => state.pending,
      getInflightOp: () => null,
    };
    // The official-site fixture models a known ShareJS document. The
    // third-party fixture intentionally keeps its existing older model shape.
    if (official) {
      model.isHistoryOT = () => state.historyOT === true;
      model.hasBufferedOps = () => state.buffered === true;
      model.track_changes_as = null;
    }
    state.currentDocument = model;
    state.currentDocumentId = id;
    state.openDocName = 'main.tex';
    if (params.has('project')) {
      state.openDocWithId = async (docId) => {
        state.opening = true;
        state.currentDocumentId = state.id = docId;
        state.openDocName = docId[0] === '4' ? 'extra.tex' : 'main.tex';
        await new Promise((r) => setTimeout(r, 60));
        const text = await window.openFixture(docId);
        model.doc_id = docId;
        if (state.foreign)
          window.dispatchEvent(
            new CustomEvent('doc:after-opened', { detail: { docId: '7'.repeat(24), isNewDoc: false } }),
          );
        window.dispatchEvent(new CustomEvent('doc:after-opened', { detail: { docId, isNewDoc: false } }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
        window.dispatchEvent(new CustomEvent('doc:after-opened', { detail: { docId, isNewDoc: true } }));
        setTimeout(() => {
          view.setState(make(text));
          state.opening = false;
          if (state.protect === docId) model.ranges.comments.push({});
          window.dispatchEvent(new CustomEvent('doc:after-opened', { detail: { docId, isNewDoc: false } }));
        }, 100);
        if (docId === other) throw Error('late mount');
      };
    }
    const get = (key) =>
      ({
        'editor.view': view,
        'editor.open_doc_id': state.id,
        'editor.open_doc_name': state.openDocName,
        'editor.showVisual': state.showVisual ?? state.storeVisual,
      })[key];
    if (!params.has('legacy')) window.overleaf = { unstable: { store: { get } } };
    window.fixture = {
      view,
      state,
      model,
      treeContext: tree,
      features,
      log,
      other,
      undo: () => undo(view),
      redo: () => redo(view),
      replace: () => view.setState(make(model.getSnapshot())),
      edit: (insert) => view.dispatch({ changes: { from: 0, insert } }),
    };
  }, []);
  return <div ref={container} />;
}
const tree = {
  projectId,
  fileTreeData: {
    _id: '9'.repeat(24),
    docs: [{ _id: id, name: 'main.tex' }],
    fileRefs: [],
    folders: [{ _id: '8'.repeat(24), name: 'sub', docs: [{ _id: other, name: 'main.tex' }], fileRefs: [], folders: [] }],
  },
};
if (params.has('project')) {
  tree.fileTreeData.folders[0].folders.push({
    _id: '7'.repeat(24),
    name: 'nested',
    docs: [{ _id: '4'.repeat(24), name: 'extra.tex' }],
    fileRefs: [],
    folders: [],
  });
  window.tree = tree.fileTreeData;
}
const source = params.has('legacy') ? (
  <Source />
) : (
  <Tree.Provider value={tree}>
    <Permissions.Provider value={permissionState}>
      <Editor.Provider value={state}>
        {official ? <Features.Provider value={features}><Source /></Features.Provider> : <Source />}
      </Editor.Provider>
    </Permissions.Provider>
  </Tree.Provider>
);
createRoot(document.getElementById('root')).render(source);

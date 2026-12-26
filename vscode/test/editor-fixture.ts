// Isolated Extension Host entry for testing the production sidebar. No network or sync engine.
import * as v from 'vscode';
import { Sidebar } from '../src/sidebar';
import { binding, pair } from '../src/store';
import { join } from 'node:path';
export async function activate(context: v.ExtensionContext) {
  const root = v.workspace.workspaceFolders![0]!.uri.fsPath;
  const doc = await v.workspace.openTextDocument(v.Uri.file(join(root, 'paper.tex')));
  const local = doc.getText();
  const p = pair('paper.tex', 'main.tex');
  const b = binding('000000000000000000000000', root);
  b.pairs = [p];
  const sidebar = new Sidebar(context, async () => {});
  sidebar.b = b;
  sidebar.rows = [
    {
      pair: p,
      status: '冲突 · 请审阅',
      review: {
        local,
        remote: local.replace('here', 'there').replace('A\nB\n', 'C\n').replace('tail\n', 'second\ntail\n'),
        base: local.replace('here', 'before').replace('A\nB\n', 'old\n').replace('tail\n', 'first\ntail\n'),
        fingerprint: 'fixture',
        id: p.id,
      },
    },
  ];
  sidebar.refresh();
  return {
    count: () => sidebar.conflictCount(),
    shelve: () => {
      p.shelved = true;
      sidebar.refresh();
    },
  };
}

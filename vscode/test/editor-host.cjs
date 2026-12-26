const assert = require('node:assert/strict');
const v = require('vscode');
exports.run = async () => {
  const ext = v.extensions.getExtension('local-paper-tools.overleaf-file-sync');
  const api = await ext.activate();
  const uri = v.Uri.joinPath(v.workspace.workspaceFolders[0].uri, 'paper.tex');
  const editor = await v.window.showTextDocument(uri);
  await v.commands.executeCommand('overleafSync.files.focus');
  const markers = async () =>
    (await v.commands.executeCommand('vscode.executeCodeLensProvider', uri, 10)).filter(
      (l) => l.command?.command === 'overleafSync.openReview',
    );
  const found = await markers();
  console.log('Marker test:', api.count(), found.map((l) => l.command.title).join('/'));
  assert.equal(api.count(), 3);
  assert.deepEqual(
    found.map((l) => l.range.start.line + 1),
    [22, 24, 26],
  );
  assert(found.every((l) => l.range.isSingleLine));
  assert.match(found[1].command.title, /第 24–25 行/);
  assert.match(found[2].command.title, /第 26 行后/);
  await editor.edit((b) => b.insert(new v.Position(0, 0), '% changed\n'));
  assert.equal((await markers()).length, 0);
  await v.commands.executeCommand('undo');
  assert.equal((await markers()).length, 3);
  api.shelve();
  assert.equal((await markers()).length, 0);
  console.log('Marker test passed on', v.version);
};

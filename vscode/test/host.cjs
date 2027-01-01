// Executed by VS Code via --extensionTestsPath in a temporary profile.
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
exports.run = async function () {
  const extension = vscode.extensions.getExtension('local-paper-tools.overleaf-file-sync');
  assert(extension, 'Extension unavailable');
  for (const resource of ['dist/compare.js', 'dist/pairing.js', 'dist/backups.js', 'dist/transfer.js', 'assets/compare.css', 'assets/pairing.css', 'assets/backups.css', 'assets/transfer.css']) {
    assert((await fs.stat(path.join(extension.extensionPath, resource))).isFile(), resource + ' unavailable');
  }
  await extension.activate();
  const registered = await vscode.commands.getCommands(true);
  const checkId = 'overleafSync.check';
  const { commands, menus } = extension.packageJSON.contributes;
  const checks = commands.filter(({ command }) => command === checkId);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].title, '检查差异');
  assert.equal(checks[0].category, 'Overleaf Sync');
  for (const id of [checkId, 'overleafSync.browserCheck']) {
    assert(commands.some(({ command }) => command === id), id + ' missing from manifest');
    const conditions = menus.commandPalette.filter(({ command }) => command === id);
    assert(conditions.every(({ when }) => when === undefined || when === 'true'), id + ' hidden from command palette');
  }
  for (const id of [
    'connect',
    'check',
    'bindings',
    'restart',
    'backups',
    'sync',
    'manage',
    'settings',
    'review',
    'browserConnect',
    'browserProject',
    'browserManage',
    'browserMode',
    'browserSync',
    'browserReview',
    'browserBatch',
    'browserCheck',
    'browserPull',
    'browserPush',
    'browserArchive',
    'browserBackups',
    'browserDisconnect',
    'transfer',
    'selectFolder',
  ]) {
    assert(registered.includes('overleafSync.' + id), id);
  }
  assert.equal(vscode.workspace.workspaceFolders.length, 1);
  const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
  assert(vscode.workspace.isTrusted);
  const uri = vscode.Uri.file(path.join(folder, 'paper.tex'));
  const bytes = await fs.readFile(uri.fsPath);
  const entries = (await fs.readdir(folder)).sort();
  await vscode.commands.executeCommand(checkId);
  assert.deepEqual((await fs.readdir(folder)).sort(), entries);
  assert.deepEqual(await fs.readFile(uri.fsPath), bytes);
  await vscode.commands.executeCommand('overleafSync.files.focus');
  const doc = await vscode.workspace.openTextDocument(uri);
  const original = doc.getText();
  const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false, preview: false });
  assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), uri.toString());
  assert(!doc.isDirty);
  assert.equal(await editor.edit((b) => b.insert(new vscode.Position(0, 0), '% transient test\n')), true);
  assert(doc.isDirty);
  assert.deepEqual(await fs.readFile(uri.fsPath), bytes);
  await vscode.window.showTextDocument(doc, { preserveFocus: false, preview: false });
  assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), uri.toString());
  await vscode.commands.executeCommand('undo');
  const deadline = Date.now() + 5000;
  while ((doc.isDirty || doc.getText() !== original) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert(!doc.isDirty);
  assert.equal(doc.getText(), original);
  assert.deepEqual(await fs.readFile(uri.fsPath), bytes);
  console.log(
    'Overleaf Sync: registered commands and sidebar, verified palette check and unconnected workspace, resources present and dirty document verified',
    vscode.version,
  );
};

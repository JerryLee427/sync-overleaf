import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { autoFixture, alternateOrigin, origin, project, wrongProject } from './auto-fixture.mjs';
import { openConnectionPage, confirmConnection, stopConnection } from './connect-fixture.mjs';

const noConsent = (api) => {
  assert.equal(api.infos.concat(api.warnings).filter(({ message }) => message === '确认浏览器连接').length, 0);
  assert.deepEqual(api.diffs, [], 'automatic checks update the sidebar without opening a comparison panel');
};

function verifyClipboard(api) {
  assert.equal(api.clip(), '用户原有剪贴板内容');
  assert.equal(api.clipboardReads(), 0);
  assert.equal(api.clipboardWrites(), 0);
}

async function waitFor(predicate, failure, milliseconds = 15_000) {
  const deadline = Date.now() + milliseconds;
  do {
    if (await predicate()) return;
    await delay(60);
  } while (Date.now() < deadline);
  assert.fail(typeof failure === 'function' ? failure() : failure);
}

function diagnostics(api, fixture) {
  const model = api.model();
  return JSON.stringify({
    state: model?.state, detail: model?.detail, rows: model?.project?.rows, hostErrors: api.errors,
    chromeErrors: fixture.messages, downloads: fixture.downloads.slice(-10),
  });
}

async function checked(api, fixture, { after = 0, milliseconds, pending = false } = {}) {
  await waitFor(() => {
    const m = api.model();
    return m?.connected && !m.busy && /^已检查/.test(m.state) && (m.project?.checked ?? 0) > after;
  }, () => 'No new automatic check. ' + diagnostics(api, fixture), milliseconds);
  const { project: info } = api.model();
  assert.equal(info.site, origin);
  assert.equal(info.projectId, project);
  assert.equal(info.mode, '自动双向');
  assert.deepEqual(info.rows.map((row) => [row.local, row.path]), [
    ['introduction.tex', 'main.tex'], ['chapter.tex', 'sub/main.tex'],
  ]);
  if (pending) {
    assert.match(info.rows[0].status, /待核验/);
    assert.match(info.rows[1].status, /待核验/);
  } else {
    assert.equal(info.rows[0].status, '本地已改 · 待推送');
    assert.equal(info.rows[1].status, '网页已改 · 待接收');
  }
  return info.checked;
}

async function stillDisconnected(api, fixture, milliseconds = 5_000) {
  const deadline = Date.now() + milliseconds;
  do {
    assert.ok(!api.model()?.connected, 'An unattended connection started. ' + diagnostics(api, fixture));
    await delay(75);
  } while (Date.now() < deadline);
}

async function manage(fixture, tab) {
  return openConnectionPage(fixture.browser(), await fixture.tabId(tab));
}

async function waitForConfirmation(panel, api, fixture) {
  try {
    await panel.locator('#confirm').waitFor({ state: 'visible' });
  } catch (error) {
    const panelStatus = await panel.locator('#status').textContent().catch(() => 'unavailable');
    throw new Error('Chrome confirmation unavailable. ' + panelStatus + ' ' + diagnostics(api, fixture), { cause: error });
  }
}

function onlyProjectTabs(fixture) {
  assert.ok(fixture.browser().pages().every((page) => !page.url().startsWith('chrome-extension:')),
    'there must be no management tab in an automatic connection');
}

test('packaged extensions reopen a previously bound project automatically and only inspect it', { timeout: 300_000 }, async (t) => {
  const fixture = await autoFixture(t);
  const oldBackup = await fixture.writePending({ onlyBackup: true });
  let previousStagePassed = true;
  const stage = (name, work) => t.test(name, { skip: !previousStagePassed && 'requires the previous scenario to pass' }, async () => {
    try {
      await work();
    } catch (error) {
      previousStagePassed = false;
      throw error;
    }
  });
  let api = await fixture.openHost();
  await fixture.openBrowser();
  let tab = await fixture.openProject();
  let saved;

  await stage('migration requires authorization from both apps and leaves saved files alone', async () => {
    // A pre-existing 0.8.2 mapping is insufficient by itself when both
    // applications have yet to establish trust.
    await stillDisconnected(api, fixture);
    noConsent(api);
    assert.equal(fixture.downloads.length, 0, 'an untrusted automatic connection must not read manuscript text');
    let panel = await manage(fixture, tab);
    await api.run('Project');
    await waitForConfirmation(panel, api, fixture);
    assert.equal(await panel.locator('#code').count(), 0, 'no field for copying a code');
    assert.equal(await panel.locator('[name="scope"][value="project"]').isChecked(), true);
    noConsent(api);
    await panel.locator('#cancel').click();
    await stillDisconnected(api, fixture, 800);
    assert.equal(api.secrets.size, 0);
    noConsent(api);
    verifyClipboard(api);
    await fixture.assertBinding();
    await panel.close();

    // Retry from a new work session so a canceled invitation is never reused.
    saved = fixture.savedState(api);
    fixture.closeHost(api);
    api = await fixture.openHost(saved);
    panel = await manage(fixture, tab);
    let received;
    api.confirm((message) => { received = message; return undefined; });
    await api.run('Project');
    await waitForConfirmation(panel, api, fixture);
    await confirmConnection(panel);
    await waitFor(() => received, () => 'The VS Code confirmation was not shown. ' + diagnostics(api, fixture));
    await stillDisconnected(api, fixture, 800);
    assert.equal(api.secrets.size, 0, 'declining in VS Code cannot establish trust');
    verifyClipboard(api);
    await fixture.assertBinding();
    await panel.close();

    // Start a new command from a reopened workspace so the canceled offers
    // cannot be mistaken for the one we accept.
    saved = fixture.savedState(api);
    fixture.closeHost(api);
    api = await fixture.openHost(saved);
    panel = await manage(fixture, tab);
    let accept;
    const decision = new Promise((resolve) => { accept = resolve; });
    received = undefined;
    api.confirm((message) => { received = message; return decision; });
    await api.run('Project');
    await waitForConfirmation(panel, api, fixture);
    const token = (await panel.locator('#sas').textContent()).trim();
    assert.ok(token, 'Chrome exposes the confirmation identifier');
    await confirmConnection(panel);
    await waitFor(() => received, () => 'The VS Code confirmation was not shown. ' + diagnostics(api, fixture));
    assert.ok(received.options.detail.includes(token), 'both apps show the same confirmation identifier');
    assert.ok(received.options.detail.includes(project), 'confirmation identifies the target document project');
    const inspectedFiles = () => fixture.downloads.filter(({ documentId }) => documentId !== '2'.repeat(24)).length;
    const before = inspectedFiles();
    await stillDisconnected(api, fixture, 750);
    assert.equal(api.secrets.size, 0, 'Chrome consent alone cannot establish trust');
    assert.equal(inspectedFiles(), before, 'no project inspection runs before consent on both sides');
    accept(received.label);
    await checked(api, fixture);
    assert.ok(api.secrets.size > 0);
    assert.equal(api.infos.concat(api.warnings).filter(({ message }) => message === '确认浏览器连接').length, 1);
    verifyClipboard(api);
    await fixture.assertBinding();
    assert.equal(await readFile(oldBackup.backup, 'utf8'), oldBackup.original);
    await fixture.assertUnchanged(tab);
    saved = fixture.savedState(api);
    let checkedAt = api.model().project.checked;
    await panel.close();
    onlyProjectTabs(fixture);
    assert.ok(api.model()?.connected);
    await tab.reload();
    checkedAt = await checked(api, fixture, { after: checkedAt, milliseconds: 72_000 });
    assert.ok(checkedAt > 0);
    onlyProjectTabs(fixture);
    await fixture.assertUnchanged(tab);
  });

  await stage('both restart orders and launching together need zero clicks', async () => {
    // Chrome project already open, then VS Code opens the original workspace.
    fixture.closeHost(api);
    api = await fixture.openHost(saved);
    await checked(api, fixture, { milliseconds: 72_000 });
    noConsent(api);
    verifyClipboard(api);
    onlyProjectTabs(fixture);
    await fixture.assertUnchanged(tab);

    // VS Code running before a new Chrome process with the same profile.
    const before = api.model().project.checked;
    await tab.close();
    await fixture.closeBrowser();
    await waitFor(() => !api.model()?.connected, 'VS Code did not notice Chrome closing');
    await fixture.openBrowser();
    tab = await fixture.openProject();
    await checked(api, fixture, { after: before });
    noConsent(api);
    verifyClipboard(api);
    onlyProjectTabs(fixture);

    // Reopen the editor and VS Code together with neither app supplying a
    // manual connection request. A separate browser process proves durable
    // Chrome trust instead of a still-live WebSocket.
    fixture.closeHost(api);
    await tab.close();
    await fixture.closeBrowser();
    await fixture.openBrowser();
    const [next, page] = await Promise.all([fixture.openHost(saved), fixture.openProject()]);
    api = next;
    tab = page;
    await checked(api, fixture);
    noConsent(api);
    verifyClipboard(api);
    onlyProjectTabs(fixture);
    await fixture.assertBinding();
    await fixture.assertUnchanged(tab);
  });

  await stage('disconnect on either side lasts until resume or workspace reopen', async () => {
    await api.run('Disconnect');
    await waitFor(() => /本次已断开/.test(api.model()?.state ?? ''), () => diagnostics(api, fixture));
    await tab.reload();
    await stillDisconnected(api, fixture);
    await api.run('Disconnect', 'reconnect');
    await checked(api, fixture);
    noConsent(api);
    onlyProjectTabs(fixture);

    let panel = await manage(fixture, tab);
    await stopConnection(panel);
    await waitFor(() => /本次已断开/.test(api.model()?.state ?? ''), () => diagnostics(api, fixture));
    await panel.close();
    await tab.close();
    tab = await fixture.openProject();
    await stillDisconnected(api, fixture);

    // Chrome exposes the same choice on the currently opened project.
    panel = await manage(fixture, tab);
    await panel.getByRole('button', { name: '重新连接', exact: true }).click();
    await checked(api, fixture);
    noConsent(api);
    await stopConnection(panel);
    await waitFor(() => /本次已断开/.test(api.model()?.state ?? ''), () => diagnostics(api, fixture));
    await panel.close();
    fixture.closeHost(api);
    api = await fixture.openHost(saved);
    await checked(api, fixture, { milliseconds: 72_000 });
    noConsent(api);
    onlyProjectTabs(fixture);
    await fixture.assertBinding();
    await fixture.assertUnchanged(tab);
  });

  await stage('ambiguous and same-named tabs never redirect an active project', async () => {
    const active = api.model().project.checked;
    const duplicate = await fixture.openProject(project, 'second-tab');
    const wrong = await fixture.openProject(wrongProject);
    const wrongSite = await fixture.openProject(project, '', alternateOrigin);
    assert.equal(await wrong.title(), await tab.title());
    assert.equal(await wrongSite.title(), await tab.title());
    await duplicate.bringToFront();
    await wrong.bringToFront();
    await wrongSite.bringToFront();
    assert.equal(api.model().project.checked, active, 'switching frontmost tabs must not switch the active project');
    fixture.closeHost(api);
    api = await fixture.openHost(saved);
    const worker = await fixture.serviceWorker();
    const realTab = await fixture.tabId(tab);
    await waitFor(() => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), realTab).then((badge) => badge === '选择'),
      () => 'Chrome did not surface an ambiguous project. ' + diagnostics(api, fixture), 72_000);
    assert.ok(!api.model()?.connected);
    const panel = await manage(fixture, duplicate);
    await panel.locator('#connect').click();
    await checked(api, fixture);
    const selectedTab = await fixture.tabId(duplicate);
    await waitFor(() => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), selectedTab).then((badge) => badge === '已连'),
      'the explicit tab selection must take effect');
    assert.notEqual(await worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), realTab), '已连');
    await panel.close();
    await tab.close();
    tab = duplicate;
    assert.equal(fixture.downloads.filter(({ site, projectId }) => site !== origin || projectId !== project).length, 0);
    await wrong.close();
    await wrongSite.close();
    noConsent(api);
    onlyProjectTabs(fixture);
    await fixture.assertUnchanged(tab);
  });

  await stage('when two VS Code windows match, Chrome waits for the choice', async () => {
    await tab.close();
    fixture.closeHost(api);
    const [first, second] = await Promise.all([
      fixture.openHost(saved),
      fixture.openHost({ ...saved, workspaceState: new Map(saved.workspaceState) }),
    ]);
    api = first;
    tab = await fixture.openProject();
    const realTab = await fixture.tabId(tab);
    const worker = await fixture.serviceWorker();
    await waitFor(() => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), realTab).then((badge) => badge === '选择'),
      'Chrome did not surface the two available VS Code windows', 20_000);
    assert.ok(!first.model()?.connected);
    assert.ok(!second.model()?.connected);
    await fixture.assertUnchanged(tab);

    const panel = await manage(fixture, tab);
    const choices = panel.locator('#workspace');
    await choices.waitFor({ state: 'visible' });
    await choices.selectOption({ index: 1 });
    await panel.locator('#connect').click();
    await waitFor(() => [first, second].some((candidate) => candidate.model()?.project?.checked),
      () => [diagnostics(first, fixture), diagnostics(second, fixture)].join('\n'));
    api = first.model()?.connected ? first : second;
    const other = api === first ? second : first;
    await checked(api, fixture);
    assert.ok(!other.model()?.connected, 'one manual choice must never connect both workspaces');
    await panel.close();
    fixture.closeHost(other);
    noConsent(api);
    onlyProjectTabs(fixture);
  });

  await stage('a pending write stays blocked and the original backup stays available', async () => {
    fixture.closeHost(api);
    const { backup, original } = await fixture.writePending();
    api = await fixture.openHost(saved);
    await checked(api, fixture, { pending: true, milliseconds: 72_000 });
    noConsent(api);
    assert.equal(await readFile(fixture.pendingFile, 'utf8'), original);
    assert.equal(await readFile(backup, 'utf8'), original);
    await fixture.assertBinding();
    await fixture.assertUnchanged(tab);
    fixture.closeHost(api);
    // Clear only this synthetic fixture before checking independent recovery
    // cases. The backup remains on disk throughout both cases.
    await rm(fixture.pendingFile);
  });

  await stage('saved Git keeps priority, and removing a browser binding prevents auto-connection', async () => {
    const { id, path, original } = await fixture.writePausedGit();
    const gitState = new Map(saved.workspaceState);
    gitState.set('overleafSync.binding', id);
    const downloadsBefore = fixture.downloads.length;
    const git = await fixture.openHost({ ...saved, workspaceState: gitState }, id);
    await tab.reload();
    await stillDisconnected(git, fixture);
    noConsent(git);
    assert.equal(await readFile(path, 'utf8'), original);
    assert.equal(git.workspaceState.get('overleafSync.binding'), id);
    assert.equal(fixture.downloads.length, downloadsBefore, 'browser discovery must not run a check over an existing Git connection');
    fixture.closeHost(git);
    await rm(path);

    api = await fixture.openHost(saved);
    await checked(api, fixture);
    await api.runRaw('restart');
    assert.match(api.warnings.at(-1).message, /解除绑定/);
    await assert.rejects(readFile(fixture.bindingFile, 'utf8'), { code: 'ENOENT' });
    assert.equal(await readFile(oldBackup.backup, 'utf8'), oldBackup.original);
    fixture.closeHost(api);
    api = await fixture.openHost(saved);
    await tab.reload();
    await stillDisconnected(api, fixture);
    assert.deepEqual(api.errors, []);
    noConsent(api);
    await fixture.assertUnchanged(tab);
    onlyProjectTabs(fixture);
  });
});

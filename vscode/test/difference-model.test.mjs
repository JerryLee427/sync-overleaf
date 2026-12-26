import { expect, test, vi } from 'vitest';
vi.mock('vscode', () => ({}));
import { Sidebar } from '../src/sidebar';
import { BrowserProject } from '../src/browser/project';

test('Git sidebar sends a count and unchanged status without source text', () => {
  const sidebar = Object.create(Sidebar.prototype);
  const sent = [];
  sidebar.byId = new Map();
  sidebar.view = { webview: { postMessage: (model) => sent.push(model) } };
  const pair = { id: '1', local: 'a.tex', cloud: 'a.tex' };
  sidebar.b = { root: '/project', project: 'id', mode: 'preview', minutes: 5, pairs: [pair] };
  sidebar.rows = [{ pair, status: '首次待对齐', review: {
    id: '1', fingerprint: 'x', local: 'private local\n', remote: 'private remote\n',
  } }];
  sidebar.send();
  expect(sent[0].files[0]).toMatchObject({ status: '首次待对齐', differenceLines: 1 });
  expect(JSON.stringify(sent)).not.toContain('private local');
  expect(JSON.stringify(sent)).not.toContain('private remote');
});

test('browser project check calculates and publishes only count metadata', async () => {
  const file = { path: 'a.bib', documentId: '1'.repeat(24) };
  const mapping = { local: 'a.bib', ...file };
  const plan = { status: '首次不同 · 请审阅', blocked: '', equal: false };
  const link = { connected: true, site: 'https://www.overleaf.com', request: async () => ({
    kind: 'copy', file, text: 'private remote\n', issue: '', active: false,
  }) };
  const guard = { authorized: true, prepare: async () => [] };
  const project = new BrowserProject('/home', '/root', link, () => ({ scan: async () => ({
    text: 'private local\n', plan,
  }) }), {}, guard, () => {}, async (fn) => fn());
  const inventory = { locals: ['a.bib'], files: [file], excluded: 0, canOpen: true };
  project.store = { projectId: '2'.repeat(24), site: link.site };
  project.config = { pairs: [mapping] };
  project.load = async () => { project.inventory = inventory; return inventory; };
  await project.check();
  expect(project.model.rows[0]).toMatchObject({ status: plan.status, differenceLines: 1 });
  expect(JSON.stringify(project.model)).not.toContain('private local');
  expect(JSON.stringify(project.model)).not.toContain('private remote');
});

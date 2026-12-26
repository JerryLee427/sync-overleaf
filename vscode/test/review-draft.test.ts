import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const mock = vi.hoisted(() => ({ panels: [] as any[], warnings: [] as string[] }));
vi.mock('vscode', () => ({
  Uri: { joinPath: (_uri: unknown, ...parts: string[]) => parts.join('/') },
  ViewColumn: { Active: 1 },
  window: {
    showWarningMessage: async (message: string) => { mock.warnings.push(message); return '重新比较'; },
    createWebviewPanel: () => {
      let receive: (m: any) => void, disposed: () => void;
      const panel: any = {
        messages: [], reveal() {},
        onDidDispose(fn: () => void) { disposed = fn; },
        dispose() { disposed?.(); },
        webview: {
          cspSource: 'test:', asWebviewUri: (x: unknown) => x,
          onDidReceiveMessage(fn: (m: any) => void) { receive = fn; return { dispose() {} }; },
          postMessage(msg: unknown) { panel.messages.push(msg); return Promise.resolve(true); },
          set html(_value: string) {},
        },
        send(msg: unknown) { receive(msg); },
      };
      mock.panels.push(panel);
      return panel;
    },
  },
}));
import { reviewPanel } from '../src/review';
const dirs: string[] = [];
afterEach(async () => {
  for (const p of mock.panels.splice(0)) p.dispose();
  mock.warnings = [];
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function ready() {
  const p = mock.panels.at(-1);
  p.send({ kind: 'ready' });
  await wait(30);
  return { p, init: p.messages.find((m: any) => m.kind === 'init') };
}

test('restore drafts reopen for the same backup, stay separate for other backups, and preserve stale edits for reference', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-draft-'));
  dirs.push(dir);
  const r = { id: 'pair1', fingerprint: 'first', local: 'local\n', remote: 'remote\n', target: 'backup one\n' };
  const open = (review: typeof r) => reviewPanel({} as any, dir, 'a ↔ a', review, async () => {}, true);
  await open(r);
  let { p, init } = await ready();
  const edited = structuredClone(init.blocks);
  edited[0].value = 'my selected text\n'; edited[0].open = false;
  p.send({ kind: 'draft', blocks: edited });
  await wait(30);
  p.dispose();
  await open(r);
  ({ p, init } = await ready());
  expect(init.blocks[0].value).toBe('my selected text\n');
  p.dispose();
  await open({ ...r, target: 'backup two\n' });
  ({ p, init } = await ready());
  expect(init.blocks.map((b: any) => b.value).join('')).toBe('backup two\n');
  expect(init.previous).toBeUndefined();
  p.send({ kind: 'draft', blocks: init.blocks });
  await wait(30);
  p.dispose();
  await open(r);
  ({ p, init } = await ready());
  expect(init.blocks[0].value).toBe('my selected text\n');
  p.dispose();
  await open({ ...r, fingerprint: 'changed', local: 'new local\n' });
  ({ p, init } = await ready());
  expect(init.previous).toBe('my selected text\n');
  expect(init.blocks.map((b: any) => b.value).join('')).toBe(r.target);
  p.dispose();
  expect((await readdir(dir)).filter((name) => name.startsWith('restore-'))).toHaveLength(2);
});

test('too many draft blocks are rejected with a clear warning before any review panel opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-limit-'));
  dirs.push(dir);
  const blocks = Array.from({ length: 20001 }, () => ({ local: 'a', remote: 'a', base: '', value: 'a', open: false }));
  const r = { id: 'overlimit', fingerprint: 'fp', local: 'a'.repeat(blocks.length), remote: 'a'.repeat(blocks.length) };
  await writeFile(join(dir, 'draft-overlimit.json'), JSON.stringify({ fingerprint: r.fingerprint, blocks }));
  const opened = await reviewPanel({} as any, dir, 'large.tex', r, async () => {});
  expect(opened).toBe(false);
  expect(mock.panels).toHaveLength(0);
  expect(mock.warnings.at(-1)).toContain('超过 20,000 个区间');
});

test('a new draft identity does not reuse the old selection and keeps the old draft', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'switch-review-draft-'));
  dirs.push(dir);
  const old = { id: 'original-pair', fingerprint: 'old-fingerprint', local: 'local\n', remote: 'remote\n' };
  await reviewPanel({} as any, dir, 'a ↔ a', old, async () => {});
  let { p, init } = await ready();
  const edited = structuredClone(init.blocks);
  edited[0].value = 'previous manual selection\n'; edited[0].open = false;
  p.send({ kind: 'draft', blocks: edited });
  await wait(30);
  p.dispose();
  const original = await readFile(join(dir, 'draft-original-pair.json'), 'utf8');

  const fresh = { ...old, draftId: 'new-draft', fingerprint: 'new-fingerprint' };
  await reviewPanel({} as any, dir, 'a ↔ a', fresh, async () => {});
  ({ p, init } = await ready());
  expect(init.blocks.map((b: any) => b.value).join('')).not.toBe('previous manual selection\n');
  expect(init.previous).toBeUndefined();
  p.send({ kind: 'draft', blocks: init.blocks });
  await wait(30);
  p.dispose();
  expect(await readFile(join(dir, 'draft-original-pair.json'), 'utf8')).toBe(original);
  expect(await readFile(join(dir, 'draft-new-draft.json'), 'utf8')).toContain('new-fingerprint');
});

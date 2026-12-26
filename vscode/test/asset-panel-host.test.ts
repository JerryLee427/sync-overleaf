import { beforeEach, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({
  receive: undefined as undefined | ((message: unknown) => void),
  close: [] as Array<() => void>, messages: [] as Array<any>, choices: [] as string[][],
  scans: [] as string[][], executed: 0, decisions: [] as string[],
}));
vi.mock('vscode', () => ({
  ViewColumn: { Active: 1 },
  Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p }), joinPath: (_uri: unknown, ...parts: string[]) => parts.join('/') },
  commands: { executeCommand: async () => {} },
  window: {
    showOpenDialog: async () => h.choices.shift()?.map((p) => ({ scheme: 'file', fsPath: p })),
    showWarningMessage: async () => '确认传输',
    createWebviewPanel: () => ({
      onDidDispose: (fn: () => void) => { h.close.push(fn); },
      webview: { cspSource: 'test:', asWebviewUri: (x: unknown) => x,
        onDidReceiveMessage: (fn: (message: unknown) => void) => { h.receive = fn; return { dispose() {} }; },
        postMessage: async (m: unknown) => { h.messages.push(m); return true; }, html: '' },
    }),
  },
}));
vi.mock('../src/assets/manager', () => ({ AssetManager: class {
  async listRemote() { return { files: [{ path: 'fig/existing.png', version: 'v' }], folders: ['fig'] }; }
  async listUncertain() { return []; }
  async scanLocal(paths: string[], mode: string) {
    h.scans.push(paths);
    return { mode, warnings: [], files: paths.map((p, i) => ({ id: String(i), absolute: p, path: p.split('/').at(-1), size: 1, selected: true })) };
  }
  async plan() { return { id: 'plan', direction: 'upload', target: '', warnings: [], items: [
    { id: 'one', source: '/source.png', target: 'source.png', size: 1, selected: false, status: 'failed', action: 'skip' },
  ] }; }
  async decide(plan: any, id: string, action: string) {
    h.decisions.push(`${id}:${action}`);
    plan.items[0].status = 'pending'; plan.items[0].action = 'transfer'; plan.items[0].selected = true;
    return plan;
  }
  async execute(plan: any) { h.executed++; return { items: plan.items, cancelled: false }; }
} }));
import { openTransferPanel } from '../src/assets/panel';
import type { AssetSession } from '../src/assets/types';

const session = { home: '/test', root: '/paper', kind: 'browser', site: 'https://www.overleaf.com', projectId: 'p', current: async () => {} } as AssetSession;
const context = { extensionUri: {} } as any;
const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
const send = async (message: unknown) => { h.receive?.(message); await tick(); };
beforeEach(() => { h.receive = undefined; h.close = []; h.messages = []; h.choices = []; h.scans = []; h.executed = 0; h.decisions = []; });

test('local file picks accumulate across directories and can be cleared', async () => {
  const pending = openTransferPanel(context, session);
  await send({ kind: 'ready' });
  h.choices.push(['/paper/正文/结果.pdf'], ['/paper/附录/结果.pdf']);
  await send({ kind: 'chooseFiles' }); await send({ kind: 'chooseFiles' });
  expect(h.scans).toEqual([['/paper/正文/结果.pdf'], ['/paper/正文/结果.pdf', '/paper/附录/结果.pdf']]);
  expect(h.messages.at(-1).state.sourceLabel).toContain('2 项');
  await send({ kind: 'clearSource' });
  h.choices.push(['/paper/new.png']); await send({ kind: 'chooseFiles' });
  expect(h.scans.at(-1)).toEqual(['/paper/new.png']);
  h.close.forEach((fn) => fn()); await pending;
});

test('the host rejects forged remote paths and rechecking failures does not execute a write', async () => {
  const pending = openTransferPanel(context, session);
  await send({ kind: 'ready' });
  await send({ kind: 'direction', value: 'download' });
  await send({ kind: 'remoteFiles', paths: ['../../outside'] });
  expect(h.messages.at(-1).state.notice).toMatch(/清单|重新选择/);
  await send({ kind: 'direction', value: 'upload' });
  h.choices.push(['/paper/a.png']); await send({ kind: 'chooseFiles' }); await send({ kind: 'prepare' });
  await send({ kind: 'retry', id: 'one' });
  expect(h.decisions).toEqual(['one:include']);
  expect(h.executed).toBe(0);
  expect(h.messages.at(-1).state.notice).toMatch(/重新检查/);
  h.close.forEach((fn) => fn()); await pending;
});

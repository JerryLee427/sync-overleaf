import { beforeEach, expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  receive: undefined as undefined | ((message: unknown) => void),
  close: undefined as undefined | (() => void),
  sent: [] as unknown[],
  disposed: false,
}));
vi.mock('vscode', () => ({
  ViewColumn: { Active: 1 },
  window: {
    createWebviewPanel: () => ({
      webview: {
        html: '',
        onDidReceiveMessage: (handler: (message: unknown) => void) => {
          harness.receive = handler;
          return { dispose: () => { harness.disposed = true; } };
        },
        postMessage: async (message: unknown) => { harness.sent.push(message); return true; },
      },
      onDidDispose: (handler: () => void) => { harness.close = handler; },
      dispose: () => { harness.close?.(); },
    }),
  },
}));
vi.mock('../src/webview', () => ({ resources: () => ({}), page: () => '<html></html>' }));
import { compare } from '../src/compare';
import type { Uri } from 'vscode';

const uri = {} as Uri;
const data = { localPath: 'a/main.tex', remotePath: 'b/main.tex', local: '本地', remote: '网页', source: '网页服务器', status: '首次不同' };
beforeEach(() => { harness.receive = undefined; harness.close = undefined; harness.sent = []; harness.disposed = false; });

test('read-only mode opens immediately and delivers unchanged originals on ready', async () => {
  expect(await compare(uri, data)).toBeUndefined();
  harness.receive?.({ kind: 'ready' });
  expect(harness.sent).toEqual([{ kind: 'init', data }]);
  harness.close?.();
  expect(harness.disposed).toBe(true);
});
test('only the first valid direction is accepted and closing releases the listener', async () => {
  const result = compare(uri, { ...data, decide: true });
  harness.receive?.({ kind: 'decide', decision: 'wrong' });
  harness.receive?.({ kind: 'decide', decision: 'push' });
  harness.receive?.({ kind: 'decide', decision: 'pull' });
  expect(await result).toBe('push');
  expect(harness.sent).toEqual([{ kind: 'settled', decision: 'push' }]);
  harness.close?.();
  expect(harness.disposed).toBe(true);
});
test('closing or cancelling a pending decision returns undefined', async () => {
  const closing = compare(uri, { ...data, decide: true });
  harness.close?.();
  expect(await closing).toBeUndefined();
  const cancelling = compare(uri, { ...data, acknowledge: true });
  harness.receive?.({ kind: 'decide', decision: 'cancel' });
  expect(await cancelling).toBeUndefined();
});
test('acknowledgement rejects direction choices and accepts only confirmation', async () => {
  const result = compare(uri, { ...data, acknowledge: true });
  harness.receive?.({ kind: 'decide', decision: 'push' });
  harness.receive?.({ kind: 'decide', decision: 'pull' });
  expect(harness.sent).toEqual([]);
  harness.receive?.({ kind: 'decide', decision: 'skip' });
  expect(await result).toBe('skip');
});

test('browser comparison only accepts merge when explicitly enabled', async () => {
  const noMerge = compare(uri, { ...data, decide: true });
  harness.receive?.({ kind: 'decide', decision: 'merge' });
  expect(harness.sent).toEqual([]);
  harness.receive?.({ kind: 'decide', decision: 'skip' });
  expect(await noMerge).toBe('skip');
  const enabled = compare(uri, { ...data, decide: true, merge: true });
  harness.receive?.({ kind: 'decide', decision: 'merge' });
  expect(await enabled).toBe('merge');
  expect(harness.sent).toContainEqual({ kind: 'settled', decision: 'merge' });
});

test('direct Git decisions reject forged commands, remain retryable and serialize confirmation', async () => {
  let complete!: (accepted: boolean) => void;
  const apply = vi.fn(() => new Promise<boolean>((resolve) => { complete = resolve; }));
  const merge = vi.fn(async () => true);
  const result = compare(uri, { ...data, decide: true }, { apply, merge });
  harness.receive?.({ kind: 'decide', decision: 'push' });
  expect(apply).not.toHaveBeenCalled();
  harness.receive?.({ kind: 'ready' });
  harness.receive?.({ kind: 'decide', decision: 'cancel' });
  harness.receive?.({ kind: 'decide', decision: 'invalid' });
  expect(apply).not.toHaveBeenCalled();
  harness.receive?.({ kind: 'decide', decision: 'push' });
  harness.receive?.({ kind: 'decide', decision: 'pull' });
  expect(apply).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledWith('push');
  complete(false);
  await vi.waitFor(() => expect(harness.sent).toContainEqual({ kind: 'retry', message: '已取消，仍可选择版本。' }));
  harness.receive?.({ kind: 'decide', decision: 'pull' });
  expect(apply).toHaveBeenCalledTimes(2);
  complete(true);
  expect(await result).toBe('pull');
  expect(harness.disposed).toBe(true);
  expect(merge).not.toHaveBeenCalled();
});

test('direct failures and cancelled merge preserve the panel and allow retry', async () => {
  const apply = vi.fn(async () => { throw Error('原文已经变化'); });
  const merge = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const result = compare(uri, { ...data, decide: true }, { apply, merge });
  harness.receive?.({ kind: 'ready' });
  harness.receive?.({ kind: 'decide', decision: 'push' });
  await vi.waitFor(() => expect(harness.sent).toContainEqual({ kind: 'retry', message: '原文已经变化' }));
  harness.receive?.({ kind: 'decide', decision: 'merge' });
  await vi.waitFor(() => expect(merge).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(harness.sent).toContainEqual({ kind: 'retry', message: '已取消，仍可选择版本。' }));
  expect(harness.disposed).toBe(false);
  harness.receive?.({ kind: 'decide', decision: 'merge' });
  expect(await result).toBeUndefined();
  expect(merge).toHaveBeenCalledTimes(2);
  expect(harness.disposed).toBe(true);
});

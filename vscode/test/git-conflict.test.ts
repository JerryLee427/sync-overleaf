import { beforeEach, expect, test, vi } from 'vitest';

const dialog = vi.hoisted(() => ({
  response: undefined as string | undefined,
  calls: [] as { message: string; detail: string; confirm: string }[],
}));
vi.mock('vscode', () => ({
  window: {
    showWarningMessage: async (message: string, options: { detail: string }, confirm: string) => {
      dialog.calls.push({ message, detail: options.detail, confirm });
      return dialog.response;
    },
  },
}));

import { backupGitPair, chooseGitVersion } from '../src/extension';
import type { Pair } from '../src/store';
import type { Review, Choice } from '../src/engine';
import type { BackupEntry } from '../src/backup-data';
import type { Binding } from '../src/store';

const pair: Pair = { id: 'pair-id', local: 'sections/local.tex', cloud: 'chapters/remote.tex' };
const review: Review = {
  id: pair.id, fingerprint: 'original-fingerprint', local: 'local content\n', remote: 'remote content\n',
};
const binding = { project: 'project', root: '/work', pairs: [pair] } as Binding;
const saved: BackupEntry = {
  key: 'git/x', kind: 'git', project: 'project', root: '/work', site: 'https://www.overleaf.com',
  time: 1, size: 1, pinned: false, operation: '人工处理', revision: 'r',
  files: [{ local: pair.local, remote: pair.cloud, pairId: pair.id, beforeLocal: 'a', beforeRemote: 'b', target: 'c' }],
};
beforeEach(() => { dialog.response = undefined; dialog.calls = []; });

test('restore accepts only the original project, directory, pair and paths', () => {
  expect(backupGitPair(saved, 0, binding, '/work').pair).toEqual(pair);
  expect(() => backupGitPair({ ...saved, project: 'other' }, 0, binding, '/work')).toThrow();
  expect(() => backupGitPair({ ...saved, root: '' }, 0, binding, '/work')).toThrow();
  expect(() => backupGitPair(saved, 0, binding, '/another')).toThrow();
  expect(() => backupGitPair(saved, 1, binding, '/work')).toThrow();
  expect(() => backupGitPair(saved, 0, { ...binding, pairs: [{ ...pair, cloud: 'other.tex' }] }, '/work')).toThrow();
  expect(() => backupGitPair(saved, 0, { ...binding, pairs: [{ ...pair, shelved: true }] }, '/work')).toThrow();
});

test.each([
  ['push', '保留本地并推送', 'local content\n', /网页文件的整份正文将被本地版本覆盖/],
  ['pull', '保留网页并接收', 'remote content\n', /本地文件的整份正文将被网页版本覆盖/],
] as const)('%s confirms once and applies the chosen host snapshot', async (direction, confirm, text, notice) => {
  dialog.response = confirm;
  let checks = 0;
  const applied: Choice[] = [];
  expect(await chooseGitVersion(pair, review, direction, async () => { checks++; }, async (choice) => {
    applied.push(choice);
  })).toBe(true);
  expect(checks).toBe(2);
  expect(dialog.calls).toHaveLength(1);
  expect(dialog.calls[0]!.detail).toContain(pair.local);
  expect(dialog.calls[0]!.detail).toContain(pair.cloud);
  expect(dialog.calls[0]!.detail).toMatch(notice);
  expect(applied).toEqual([{ id: pair.id, fingerprint: review.fingerprint, text }]);
});

test('cancelling the confirmation never writes', async () => {
  let applied = false;
  expect(await chooseGitVersion(pair, review, 'push', async () => {}, async () => { applied = true; })).toBe(false);
  expect(dialog.calls).toHaveLength(1);
  expect(applied).toBe(false);
});

test('empty chosen side makes the destructive effect explicit', async () => {
  dialog.response = '保留网页并接收';
  let applied = '';
  await chooseGitVersion(pair, { ...review, remote: '' }, 'pull', async () => {}, async ({ text }) => { applied = text; });
  expect(dialog.calls[0]!.detail).toContain('目标文件的正文将被清空');
  expect(applied).toBe('');
});

test('a binding changed during confirmation is rejected before write', async () => {
  dialog.response = '保留本地并推送';
  let checks = 0, writes = 0;
  await expect(chooseGitVersion(pair, review, 'push', async () => {
    if (++checks === 2) throw Error('文件配对已变化');
  }, async () => { writes++; })).rejects.toThrow('文件配对已变化');
  expect(writes).toBe(0);
});

test('write failure propagates for retry without altering the snapshot', async () => {
  dialog.response = '保留网页并接收';
  await expect(chooseGitVersion(pair, review, 'pull', async () => {}, async () => {
    throw Error('审阅期间稿件已变化');
  })).rejects.toThrow('审阅期间稿件已变化');
  expect(review.remote).toBe('remote content\n');
});

import { afterEach, expect, it } from 'vitest';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLocalAdapter } from '../../src/adapters/local';
import { createIgnoreMatcher } from '../../src/core';
import type { Result } from '../../src/shared/contracts';
import type { LocalAdapter, LocalWatchEvent } from '../../src/adapters/local';
import { createDiskFixture } from './disk-fixture';

const fixtures: ReturnType<typeof createDiskFixture>[] = [];
const adapters: LocalAdapter[] = [];
afterEach(() => {
  for (const adapter of adapters.splice(0)) adapter.dispose();
  for (const fixture of fixtures.splice(0)) rmSync(fixture.workspace, { recursive: true });
});
function setup() {
  const fixture = createDiskFixture();
  fixtures.push(fixture);
  const adapter = createLocalAdapter(fixture.root, { observerConstructor: null });
  adapters.push(adapter);
  return { fixture, adapter };
}

it('reproduces repeated tree-too-large from ignored .git while scoped scan succeeds', async () => {
  const { fixture, adapter } = setup();
  const git = join(fixture.rootPath, '.git');
  mkdirSync(git);
  for (let i = 0; i < 10_001; i++) writeFileSync(join(git, `${i}.object`), '');
  const matcher = createIgnoreMatcher({ useDefaults: true, rules: [] });
  if (!matcher.ok) throw new Error('Matcher unavailable');
  const scoped = await adapter.listTree({
    include: (entry) => {
      const result = matcher.value.ignores(entry.path, entry.kind === 'directory');
      if (!result.ok) throw new Error(result.error.message);
      return !result.value;
    },
  });
  expect(scoped.ok && scoped.value.filter((entry) => entry.kind === 'file').length).toBe(3);
  const enumeratedBeforeWatch = fixture.stats.enumerated;
  const events: Result<LocalWatchEvent>[] = [];
  const watched = await adapter.watch((event) => events.push(event), {
    pollIntervalMs: 1,
    backgroundPollIntervalMs: 1,
  });
  expect(watched.ok).toBe(true);
  await expect
    .poll(() => events.filter((event) => !event.ok && event.error.code === 'tree-too-large').length, {
      timeout: 15_000,
    })
    .toBeGreaterThanOrEqual(2);
  adapter.dispose();
  expect(fixture.stats.enumerated - enumeratedBeforeWatch).toBeGreaterThanOrEqual(20_002);
  expect(fixture.stats.writes).toBe(0);
});

it('detects real disk atomic-save metadata changes and stops after disposal', async () => {
  const { fixture, adapter } = setup();
  const events: Result<LocalWatchEvent>[] = [];
  const watched = await adapter.watch((event) => events.push(event), { pollIntervalMs: 10 });
  expect(watched.ok).toBe(true);
  await expect.poll(() => events.length).toBe(1);
  writeFileSync(join(fixture.workspace, 'atomic-save.tmp'), 'new saved content\n');
  renameSync(join(fixture.workspace, 'atomic-save.tmp'), join(fixture.rootPath, 'main.tex'));
  await expect.poll(() => events.length).toBeGreaterThanOrEqual(2);
  expect(events.every((event) => event.ok && event.value.needsRevalidation)).toBe(true);
  adapter.dispose();
  const count = events.length;
  writeFileSync(join(fixture.rootPath, 'main.tex'), 'later content\n');
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(events).toHaveLength(count);
});

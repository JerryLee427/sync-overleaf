import { expect, test } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FILE_TYPES, enabledFile, validTypes } from '../../src/shared/file-types';
import { clean, safeTex, validPage } from '../../src/browser/protocol';
import { localFiles, readLocal } from '../src/local';
import { ConfigStore } from '../src/browser/mappings';

test('five text types are discovered and retain their content, unsupported types stay excluded', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sync-types-')));
  try {
    await mkdir(join(root, 'nested'));
    const names = FILE_TYPES.map((type) => `nested/sample.${type}`);
    for (const name of names) await writeFile(join(root, name), '中文\n  @article{key,}\n');
    await writeFile(join(root, 'nested/ignored.bbl'), 'generated');
    expect((await localFiles(root)).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(safeTex(name)).toBe(true);
      expect((await readLocal(root, name)).text).toBe('中文\n  @article{key,}\n');
    }
    expect(safeTex('ignored.bbl')).toBe(false);
    expect(safeTex('../sample.bib')).toBe(false);
    const files = names.map((path, index) => ({ path, documentId: (index + 1).toString().repeat(24) }));
    expect(clean(files)).toEqual(files);
    for (const { path, documentId } of files) {
      expect(validPage({ projectId: 'a'.repeat(24), documentId, path, editorEpoch: 'a'.repeat(36),
        generation: 0, text: '', blocked: '' })).toBe(true);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project type settings persist independently and existing pair remains when type is disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sync-types-config-'));
  try {
    const store = new ConfigStore(root, root, 'a'.repeat(24));
    const pairs = [{ local: 'references.bib', path: 'references.bib', documentId: 'b'.repeat(24) }];
    const first = await store.save(undefined, pairs, [], 'preview', ['tex', 'bib']);
    const paused = await store.save(first, pairs, [], 'preview', ['tex']);
    expect((await store.load())?.pairs).toEqual(pairs);
    expect(enabledFile(pairs[0]!.local, paused.types)).toBe(false);
    const restored = await store.save(paused, pairs, [], 'preview', ['tex', 'bib']);
    expect(enabledFile(pairs[0]!.local, restored.types)).toBe(true);
    expect(validTypes(['tex', 'tex'])).toBe(false);
    expect(validTypes(['bbl'])).toBe(false);
    expect(enabledFile('legacy.tex')).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

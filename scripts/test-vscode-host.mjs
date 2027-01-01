import { mkdtemp, realpath, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../vscode/package.json', import.meta.url));
const { unzipSync } = require('fflate');
const executable = process.env.VSCODE_EXE || '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const tmp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-sync-host-')));
try {
  const { version } = require('../vscode/package.json');
  const data = unzipSync(await readFile('dist/overleaf-file-sync-' + version + '.vsix'));
  for (const [name, bytes] of Object.entries(data)) {
    if (!name.startsWith('extension/') || name.endsWith('/')) continue;
    const file = resolve(tmp, name);
    assert.ok(file.startsWith(join(tmp, 'extension') + '/'));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await mkdir(join(tmp, 'paper'));
  await writeFile(join(tmp, 'paper', 'paper.tex'), 'Temporary sample.\n');
  const result = spawnSync(
    executable,
    [
      '--user-data-dir=' + join(tmp, 'user'),
      '--use-mock-keychain',
      '--password-store=basic',
      '--extensions-dir=' + join(tmp, 'extensions'),
      '--extensionDevelopmentPath=' + join(tmp, 'extension'),
      '--extensionTestsPath=' + resolve('vscode/test/host.cjs'),
      '--disable-updates',
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-telemetry',
      '--new-window',
      join(tmp, 'paper'),
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  const output = result.stdout + '\n' + result.stderr;
  console.log(
    output
      .split('\n')
      .filter((s) => s.includes('Overleaf Sync:'))
      .join('\n'),
  );
  assert.ok(
    result.status === 0 && output.includes('verified palette check and unconnected workspace'),
    output.slice(-1800),
  );
} finally {
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
}

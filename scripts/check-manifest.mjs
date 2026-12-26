import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const directory = '.output/chrome-mv3';
const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
assert.equal(manifest.manifest_version, 3);
assert.deepEqual([...(manifest.permissions ?? [])].sort(), []);
assert.deepEqual([...manifest.host_permissions].sort(), ['https://overleaf.com/*', 'https://www.overleaf.com/*']);
assert.ok(manifest.background.service_worker);
assert.equal(manifest.action.default_popup, 'popup.html');
assert.equal(manifest.content_security_policy.extension_pages, "script-src 'self'; object-src 'self'");
for (const entry of manifest.content_scripts ?? []) {
  for (const match of entry.matches) assert.ok(/^https:\/\/(www\.)?overleaf\.com\/project\/\*$/.test(match));
}
async function inspect(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) await inspect(file);
    else if (entry.name.endsWith('.js')) {
      const source = await readFile(file, 'utf8');
      assert.ok(!/\beval\s*\(|\bnew\s+Function\s*\(/.test(source), `Dynamic execution in ${file}`);
    }
  }
}
await inspect(directory);
console.log('MV3 manifest, restricted permissions and local-code CSP checks passed.');

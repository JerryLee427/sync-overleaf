import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { browserSite } from './browser-site.mjs';
export async function checkBrowser(dir, site = browserSite()) {
  site = browserSite(site);
  const m = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  const id = createHash('sha256')
    .update(Buffer.from(m.key, 'base64'))
    .digest('hex')
    .slice(0, 32)
    .replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, 'knfgfamcennaklfimocpikmclgjhnphe');
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.permissions, ['scripting', 'alarms']);
  assert.deepEqual(m.host_permissions, [site + '/*', 'https://www.overleaf.com/*']);
  assert.deepEqual(m.content_scripts, [
    {
      matches: [site + '/project/*', 'https://www.overleaf.com/project/*'],
      world: 'MAIN',
      js: ['editor.js'],
      run_at: 'document_start',
    },
  ]);
  assert.equal(m.background.service_worker, 'launch.js');
  assert.equal(
    m.content_security_policy.extension_pages,
    "default-src 'self'; object-src 'none'; connect-src ws://127.0.0.1:* http://127.0.0.1:*; frame-ancestors 'none'",
  );
  assert.ok(
    !m.externally_connectable &&
      !m.web_accessible_resources &&
      !m.optional_permissions &&
      !m.optional_host_permissions,
  );
  const names = await readdir(dir);
  assert.deepEqual(names.sort(), [
    'editor.js',
    'launch.js',
    'manifest.json',
    'pair.css',
    'pair.html',
    'pair.js',
  ]);
  for (const name of names.filter((s) => s.endsWith('.js'))) {
    const text = await readFile(join(dir, name), 'utf8');
    assert.doesNotMatch(
      text,
      /\beval\s*\(|\bnew\s+Function\s*\(|FixtureProviders|confirmSubmitted/,
    );
    // The page bridge has no message listener or outbound messaging. Only the
    // worker and its own management page may use the runtime port.
    const withoutRuntimePort = name === 'editor.js' ? text : text.replace(/\b(?:view\.)?port\.postMessage\(/g, '');
    assert.doesNotMatch(withoutRuntimePort, /\bpostMessage\s*\(/);
  }
}

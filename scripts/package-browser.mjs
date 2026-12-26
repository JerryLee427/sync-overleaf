import { createRequire } from 'node:module';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { checkBrowser } from './check-browser.mjs';
import { browserSite } from './browser-site.mjs';
const require = createRequire(new URL('../vscode/package.json', import.meta.url));
const { build } = require('esbuild');
const { zipSync } = require('fflate');
const src = 'src/browser';
const manifest = JSON.parse(await readFile(join(src, 'manifest.json'), 'utf8'));
const site = browserSite();
manifest.host_permissions = [site + '/*', 'https://www.overleaf.com/*'];
manifest.content_scripts[0].matches = [site + '/project/*', 'https://www.overleaf.com/project/*'];
const outdir = 'dist/overleaf-sync-chrome-' + manifest.version;
await mkdir(outdir, { recursive: true });
const files = {};
for (const name of ['manifest.json', 'pair.css', 'pair.html']) {
  const bytes = name === 'manifest.json'
    ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
    : await readFile(join(src, name));
  files[name] = bytes;
  await writeFile(join(outdir, name), bytes);
}
await build({
  entryPoints: ['launch', 'pair', 'editor'].map((k) => join(src, k + '.ts')),
  outdir,
  bundle: true,
  platform: 'browser',
  target: 'chrome116',
  define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify(site) },
});
for (const name of ['launch.js', 'pair.js', 'editor.js']) files[name] = await readFile(join(outdir, name));
await checkBrowser(outdir, site);
await writeFile(outdir + '.zip', zipSync(files));
console.log('Chrome MV3 · ' + outdir + ' + ZIP');

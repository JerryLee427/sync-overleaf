import { createRequire } from 'node:module';
import { browserSite } from './browser-site.mjs';

const require = createRequire(new URL('../vscode/package.json', import.meta.url));
const { build } = require('esbuild');
const site = browserSite();
await build({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  external: ['vscode'],
  outfile: 'dist/extension.cjs',
  define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify(site) },
});
await build({
  entryPoints: ['assets/review.js', 'assets/sidebar.js', 'assets/compare.js', 'assets/pairing.js', 'assets/backups.js', 'assets/transfer.js'],
  bundle: true,
  platform: 'browser',
  target: 'chrome128',
  outdir: 'dist',
});

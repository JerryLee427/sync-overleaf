// Run from vscode/ after npm run build. Only creates an offline fixture in a new temporary folder.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-editor-')));
const ext = path.join(out, 'extension');
fs.mkdirSync(ext);
for (const item of ['assets', 'package.json', 'dist/sidebar.js', 'dist/review.js'])
  fs.cpSync(item, path.join(ext, item), { recursive: true });
require('esbuild').buildSync({
  entryPoints: ['test/editor-fixture.ts'],
  platform: 'node',
  bundle: true,
  external: ['vscode'],
  outfile: path.join(ext, 'dist/extension.cjs'),
});
fs.mkdirSync(path.join(out, 'paper'));
fs.writeFileSync(
  path.join(out, 'paper', 'paper.tex'),
  'context\n'.repeat(21) + 'here\nother\nA\nB\nmore\ntail\n',
);
console.log(out);

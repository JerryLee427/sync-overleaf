import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  manifest: {
    name: 'Overleaf–Local Sync Prototype',
    description: 'Read-only local project scanning and Overleaf capability diagnostics.',
    permissions: [],
    host_permissions: ['https://www.overleaf.com/*', 'https://overleaf.com/*'],
    content_security_policy: { extension_pages: "script-src 'self'; object-src 'self'" },
  },
});

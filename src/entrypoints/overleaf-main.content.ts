import { installPageBridge } from '../page-bridge';
import { parseProjectUrl } from '../background';
import { diagnosticContext } from '../content';
export default defineContentScript({
  matches: ['https://www.overleaf.com/project/*', 'https://overleaf.com/project/*'],
  runAt: 'document_start', world: 'MAIN',
  main() {
    const project = parseProjectUrl(location.href);
    if (!project) return;
    const bridge = installPageBridge(diagnosticContext(project.projectId));
    window.addEventListener('pagehide', () => bridge.dispose(), { once: true });
  },
});

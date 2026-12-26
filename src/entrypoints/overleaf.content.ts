import { installContentRelay } from '../content';
export default defineContentScript({
  matches: ['https://www.overleaf.com/project/*', 'https://overleaf.com/project/*'],
  runAt: 'document_start',
  main() { installContentRelay(); },
});

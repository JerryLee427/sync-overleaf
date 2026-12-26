import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  outputDir: '../../test-results/browser-qa',
  reporter: 'list',
  use: { trace: 'retain-on-failure' },
});

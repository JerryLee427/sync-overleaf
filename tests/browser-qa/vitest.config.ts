import { defineConfig } from 'vitest/config';

// Keep the large ignored-directory reproduction out of the default suite.
export default defineConfig({
  test: {
    include: ['tests/browser-qa/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
});

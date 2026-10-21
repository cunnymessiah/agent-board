import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // node:sqlite prints an ExperimentalWarning on Node 22-24.
    execArgv: ['--disable-warning=ExperimentalWarning'],
    testTimeout: 20_000,
    // A failed wake is tried again at once: the wait between retries has its own test.
    env: { BOARD_RETRY_MS: '0' },
  },
});

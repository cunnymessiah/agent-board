import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // node:sqlite prints an ExperimentalWarning on Node 22-24.
    execArgv: ['--disable-warning=ExperimentalWarning'],
    testTimeout: 20_000,
    // A failed wake is tried again at once: the wait between retries has its own test.
    // Most tests mention agents before they join, which a pre-filled roster allows;
    // new boards start empty otherwise (tests of that clear the variable).
    env: { BOARD_RETRY_MS: '0', BOARD_PREFILL_ROSTER: '1' },
  },
});

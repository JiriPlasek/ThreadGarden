import { configDefaults, defineConfig } from 'vitest/config';
import { protocolAlias } from './protocol-alias.mjs';

// Real tests (test/real/**) spawn the user's `claude` and use their login;
// they run only through `pnpm test:real` (vitest.real.config.ts), never in CI.
// Perf tests (test/perf/**) run in their own serial pass: `pnpm test:perf`
// (vitest.perf.config.ts).
const exclude = [...configDefaults.exclude, 'test/real/**', 'test/perf/**'];

/**
 * The tests of real file events (`fs.watch`). On macOS they run after the
 * rest, one file at a time: FSEvents is slow to start a watch while the
 * runner is busy (the git tests start many processes). Elsewhere they run
 * with the rest.
 */
const WATCH_TESTS = [
  'test/files/watch.test.ts',
  'test/server/files-handlers.test.ts',
  'test/history/watcher.test.ts',
  'test/vcs/watch.test.ts',
];

export default defineConfig({
  resolve: { alias: protocolAlias },
  test: {
    exclude,
    globalSetup: ['test/temp-run.ts'],
    // Shared CI runners (Windows above all) are several times slower at disk and process
    // work than a desk PC: the default 5 s per test and 10 s per hook time out there.
    ...(process.env.CI ? { testTimeout: 15_000, hookTimeout: 30_000 } : {}),
    ...(process.platform === 'darwin'
      ? {
          projects: [
            { extends: true, test: { name: 'service', exclude: [...exclude, ...WATCH_TESTS] } },
            {
              extends: true,
              test: {
                name: 'watch',
                include: WATCH_TESTS,
                fileParallelism: false,
                sequence: { groupOrder: 1 },
              },
            },
          ],
        }
      : {}),
  },
});

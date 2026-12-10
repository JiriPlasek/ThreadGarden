import type { Reporter } from '@playwright/test/reporter';
import { MOCK_DIR_PREFIX, sweepOwnedDirs } from '../../../packages/service/src/testing/owned-temp';

/**
 * Removes the temp folders of mocks that were killed: on Windows Playwright
 * ends its web servers that way, so a mock can't remove its own. A reporter,
 * as `onExit` is the only hook that runs after the web servers have ended
 * (a global teardown runs before). With `--reporter` on the command line it
 * doesn't run; the next run's mocks then remove the folders as they start.
 */
export default class CleanTemp implements Reporter {
  printsToStdio(): boolean {
    return false;
  }

  async onExit(): Promise<void> {
    await sweepOwnedDirs(MOCK_DIR_PREFIX);
  }
}

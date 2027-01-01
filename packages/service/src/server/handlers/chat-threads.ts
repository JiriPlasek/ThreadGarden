/** Router handlers for a coordinator's threads (`chatThreads.*`), as the owner sees and stops them. */
import type { ThreadWiring } from '../../coordinator/wiring.js';
import { ServiceError, type Router } from '../router.js';

export const registerChatThreadHandlers = (router: Router, threads: ThreadWiring): void => {
  /** The owner must learn of a stop that didn't hold: the thread may start again. */
  const stopping = async (stop: Promise<void>): Promise<Record<string, never>> => {
    try {
      await stop;
    } catch (err) {
      // Already logged where it failed.
      if (err instanceof ServiceError) throw err;
      throw new ServiceError(
        'STOP_FAILED',
        "Threadgarden couldn't save the stop, so work may start again. Try to stop it once more.",
      );
    }
    return {};
  };

  router.register('chatThreads.list', async (p) => ({
    items: threads.coordinator.list(p.sessionId),
  }));
  router.register('chatThreads.effortLevels', ({ sessionId }) => threads.effortLevels(sessionId));
  router.register('chatThreads.setAutoStart', async (p) => {
    threads.setAutoStart(p);
    return {};
  });
  router.register('chatThreads.stop', (p) => stopping(threads.stop(p.sessionId)));
  router.register('chatThreads.stopAll', (p) => stopping(threads.stopAll(p.sessionId)));
  router.register('chatThreads.reviewed', async (p) => {
    threads.reviewed(p.sessionId);
    return {};
  });
  router.register('chatThreads.diff', (p) => threads.diff(p.sessionId, p.path));
};

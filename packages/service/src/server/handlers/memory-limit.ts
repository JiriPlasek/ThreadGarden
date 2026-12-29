/** Router handlers for the `memory-limit` capability; open to paired devices, as it is their machine's setting. */
import type { MemoryLimiter } from '../../machine/memory-limit.js';
import type { Router } from '../router.js';

export const registerMemoryLimitHandlers = (router: Router, limiter: MemoryLimiter): void => {
  router.register('machine.memoryLimit', () => limiter.read());
  router.register('machine.setMemoryLimit', (p) => limiter.set(p.percent));
};

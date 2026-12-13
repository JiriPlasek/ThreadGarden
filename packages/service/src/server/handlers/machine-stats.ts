/** Router handler for `machine.stats` (the `machine-stats` capability): the machine's usage right now. */
import type { MachineStatsSampler } from '../../machine/stats.js';
import type { Router } from '../router.js';

export type MachineStatsHandlerDeps = {
  sampler: Pick<MachineStatsSampler, 'latest'>;
};

export const registerMachineStatsHandlers = (
  router: Router,
  deps: MachineStatsHandlerDeps,
): void => {
  router.register('machine.stats', () => deps.sampler.latest());
};

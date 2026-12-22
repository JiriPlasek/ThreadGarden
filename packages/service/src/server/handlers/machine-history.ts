/** Router handler for `machine.history` (the `machine-history` capability): the last 24 hours. */
import type { MachineHistoryRecorder } from '../../machine/history.js';
import type { Router } from '../router.js';

export type MachineHistoryHandlerDeps = {
  recorder: Pick<MachineHistoryRecorder, 'read'>;
};

export const registerMachineHistoryHandlers = (
  router: Router,
  deps: MachineHistoryHandlerDeps,
): void => {
  router.register('machine.history', async () => deps.recorder.read());
};

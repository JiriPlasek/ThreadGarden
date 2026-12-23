/** How a machine's idle shutdown is worded (its heading, the bottom bar's Power). */
import type { MachinePowerStatus } from '@threadgarden/protocol';
import { clockTime, spanText } from './usage';

type Status = Pick<MachinePowerStatus, 'keepAwake' | 'shutsDownAt'>;

/** When it shuts itself down for being idle; null: it won't, as things are. */
export const idleShutdownAt = (s: Status | null): number | null =>
  s?.keepAwake.mode === 'off' ? s.shutsDownAt : null;

/** "Shuts down in 12 min", "Kept awake", "Kept awake until 15:00"; undefined: neither. */
export const powerText = (s: Status | null, now: number): string | undefined => {
  if (s?.keepAwake.mode === 'always') return 'Kept awake';
  if (s?.keepAwake.mode === 'until' && s.keepAwake.until !== null)
    return `Kept awake until ${clockTime(s.keepAwake.until)}`;
  const at = s?.shutsDownAt ?? null;
  return at === null ? undefined : `Shuts down in ${spanText(Math.max(0, at - now))}`;
};

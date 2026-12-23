/**
 * Every message that will go out by itself (the bottom bar's Scheduled
 * messages): the ones each machine sends later, at a time or once a usage
 * limit resets, and the ones waiting on this device for a machine that is off.
 */
import type { AwayItem, ScheduledSend } from '@threadgarden/protocol';
import type { AwayState } from '../state/away.svelte';
import type { Scopes } from '../state/scope';

export type WaitingMessage = {
  machineId: string;
  sessionId: string;
  text: string;
  /** Why it wasn't sent, when known. */
  error: string | null;
  /** When it goes out; null: not known, or it won't by itself (`failed`). */
  at: number | null;
  /** It wasn't sent, and waits for the user. */
  failed: boolean;
  waitsFor: 'time' | 'reset' | 'machine';
};

/** One a machine's service sends later. */
const ofSchedule = (machineId: string, s: ScheduledSend): WaitingMessage => {
  const failed = s.state === 'failed';
  return {
    machineId,
    sessionId: s.sessionId,
    text: s.text,
    error: failed ? (s.error ?? null) : null,
    // One held back while other chats continue (`waiting`) is due already.
    at: failed || s.waiting ? null : s.sendAt,
    failed,
    waitsFor: s.auto || s.afterLimitReset ? 'reset' : 'time',
  };
};

/** One waiting here for its machine. */
const ofQueue = (i: AwayItem): WaitingMessage => {
  const failed = i.state === 'failed';
  return {
    machineId: i.machineId,
    sessionId: i.sessionId,
    text: i.text,
    // The service gives no words for a machine that would not start.
    error: failed ? (i.reason === 'start' ? "The machine didn't come up." : i.error) : null,
    at: null,
    failed,
    waitsFor: 'machine',
  };
};

/** Failed ones first, then those with a time, then the rest. */
const rank = (m: WaitingMessage): number => (m.failed ? 0 : m.at === null ? 2 : 1);

/**
 * The messages still to go or not sent, in the order the bar means them:
 * failed first, then by time, then the rest. What an away machine would send
 * itself isn't counted, as it can't go out; what waits here for it is.
 */
export const waitingMessages = (
  scopes: Pick<Scopes, 'all'>,
  away: Pick<AwayState, 'all'>,
  isAway: (machineId: string) => boolean,
): WaitingMessage[] =>
  [
    ...scopes
      .all()
      .filter((s) => !isAway(s.machineId))
      .flatMap((s) =>
        s.scheduled.items
          .filter((i) => i.state !== 'sending')
          .map((i) => ofSchedule(s.machineId, i)),
      ),
    ...away
      .all()
      .filter((i) => i.state !== 'sending')
      .map(ofQueue),
  ].sort((a, b) => rank(a) - rank(b) || (a.at ?? 0) - (b.at ?? 0));

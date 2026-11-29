/**
 * Sidebar order of the chats that run outside Threadgarden (`claude agents`).
 * Threadgarden sees no messages of theirs until the indexer reads the
 * transcript again, so what the poller sees change stands in for them: a chat
 * that starts working was just written to, one that stops working or starts
 * waiting has handed over. Either raises its `sortAt` (`Db.raiseSortAt`) at
 * once, so a chat resumed in a terminal does not sit under "Older" meanwhile.
 */
import type { ChatStatus } from '@threadgarden/protocol';
import type { ExternalSession } from './poller.js';
import { externalStatus } from './resume-safety.js';

/**
 * What a status change says about the user. Answering a request
 * (`needsYou` → `working`) is not a message: like in Threadgarden's own chats,
 * it leaves the chat where it is; the turn's end that follows is a handoff.
 */
const meaningful = (before: ChatStatus, after: ChatStatus): boolean =>
  (after === 'needsYou' && before !== 'needsYou') ||
  (after === 'working' && (before === 'idle' || before === 'history')) ||
  (before === 'working' && after !== 'working' && after !== 'unknown') ||
  // Answered and finished between two readings: the turn's end is a handoff.
  (before === 'needsYou' && (after === 'idle' || after === 'history'));

/**
 * Returns a function to call with every reading of the external sessions; it
 * raises the chats a reading shows a message or a handoff in, and is true when
 * one moved. A chat seen for the first time (this one is new, or the service
 * just started) counts from when its process started: when it last changed is
 * not known, and a chat found already waiting must not jump to the top.
 */
export const externalSortTimes = (
  raise: (sessionId: string, at: number) => boolean,
  now: () => number,
): ((entries: readonly ExternalSession[]) => boolean) => {
  let previous = new Map<string, ChatStatus>();
  return (entries) => {
    const next = new Map<string, ChatStatus>();
    let moved = false;
    for (const e of entries) {
      if (e.sessionId === undefined) continue;
      const status = externalStatus(e);
      next.set(e.sessionId, status);
      const before = previous.get(e.sessionId);
      const at =
        before === undefined
          ? e.startedAt || undefined
          : meaningful(before, status)
            ? now()
            : undefined;
      if (at !== undefined && raise(e.sessionId, at)) moved = true;
    }
    previous = next;
    return moved;
  };
};

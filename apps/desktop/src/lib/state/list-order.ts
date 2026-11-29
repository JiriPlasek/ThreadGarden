/**
 * How a chat list takes a `chat.status` event. In the stable order (#52) a
 * status change moves nothing and a user message or handoff only moves the chat
 * up (its `sortAt`, which the event carries), so the list patches the row and
 * moves it in place instead of asking for every loaded page again. A list of
 * a service that predates it (no `sortAt` on its chats) sorts by status, and
 * Needs you and Running list chats by status: those still refetch.
 */
import {
  compareChats,
  sidebarTime,
  type ChatStatusEvent,
  type ChatSummary,
  type Place,
} from '@threadgarden/protocol';

/** Statuses during which a chat is neither unread nor back from hold (the service's `flag`). */
const BUSY: ReadonlySet<string> = new Set(['needsYou', 'working', 'unknown']);

export type StatusUpdate<T> = {
  /** The list with the change applied (undefined: nothing it shows changed). */
  items?: T[];
  /** The list must be asked for again (`reload(true)`). */
  refetch: boolean;
  /**
   * A chat not loaded rose above the last loaded one: ask for its summary and
   * refetch only if this place lists it (`mayList`).
   */
  check?: boolean;
};

/**
 * Applies `e` to `items` (a list in the service's order), where `index` is the
 * chat's row (-1: not listed). `byStatus`: the place lists chats by status
 * (Needs you, Running).
 */
export const applyStatus = <T extends ChatSummary>(
  items: readonly T[],
  index: number,
  e: Pick<ChatStatusEvent, 'status' | 'waitingFor' | 'sortAt'>,
  byStatus: boolean,
): StatusUpdate<T> => {
  const cur = items[index];
  if (!cur) {
    if (byStatus) return { refetch: true };
    // Not loaded. The service puts `sortAt` only on the event of a rise, so a
    // chat streaming elsewhere (header updates) asks nothing.
    const last = items.at(-1);
    const rose = e.sortAt !== undefined && (!last || e.sortAt > sidebarTime(last));
    return rose ? { refetch: false, check: true } : { refetch: false };
  }
  const sortAt =
    cur.sortAt !== undefined && e.sortAt !== undefined
      ? Math.max(cur.sortAt, e.sortAt)
      : cur.sortAt;
  if (cur.status === e.status && cur.waitingFor === e.waitingFor && sortAt === cur.sortAt) {
    return { refetch: false }; // header-only events (cost, model, …) change nothing shown
  }
  const busy = BUSY.has(e.status);
  const next: T = {
    ...cur,
    status: e.status,
    waitingFor: e.waitingFor,
    // A message or a handoff is activity too: the row's time is never older than its place.
    ...(sortAt === undefined ? {} : { sortAt, lastActivity: Math.max(cur.lastActivity, sortAt) }),
    unread: cur.unread && !busy,
    backFromHold: cur.backFromHold && !busy,
  };
  if (byStatus || cur.sortAt === undefined) {
    return { items: replace(items, index, next), refetch: true };
  }
  return {
    items: sortAt === cur.sortAt ? replace(items, index, next) : moveUp(items, index, next),
    refetch: false,
  };
};

const replace = <T>(items: readonly T[], index: number, next: T): T[] => {
  const out = items.slice();
  out[index] = next;
  return out;
};

/** `next` (the chat at `index`, raised) moved up to where `compareChats` puts it. */
const moveUp = <T extends ChatSummary>(items: readonly T[], index: number, next: T): T[] => {
  const out = items.slice();
  out.splice(index, 1);
  let to = 0;
  while (to < index && compareChats(out[to]!, next) < 0) to++;
  out.splice(to, 0, next);
  return out;
};

/**
 * Whether `place` can list `chat`: its project and bucket (a project lists its
 * active chats and the buckets it includes). Hidden projects and a query are
 * not known here: such a chat may be listed, which costs one refetch.
 */
export const mayList = (place: Place, chat: Pick<ChatSummary, 'projectId' | 'bucket'>): boolean => {
  switch (place.kind) {
    case 'project':
      return (
        chat.projectId === place.projectId &&
        (chat.bucket === 'active' || (place.include ?? []).includes(chat.bucket))
      );
    case 'all':
    case 'active':
      return chat.bucket === 'active';
    case 'onHold':
    case 'archived':
      return chat.bucket === place.kind;
    default:
      return true;
  }
};

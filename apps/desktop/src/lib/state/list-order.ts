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
 * The places that list chats by status, and the status with which a chat not
 * listed enters one through `chat.status`. The other ways in come with
 * `sessions.changed`, on which lists refetch anyway: an unread turn (Needs
 * you) and running background tasks of an idle chat (Running: the service's
 * `onRunningTasks`), which no `chat.status` carries.
 */
const ENTERS: Partial<Record<Place['kind'], string>> = { needsYou: 'needsYou', running: 'working' };

/**
 * Applies `e` to `items` (a list in the service's order), where `index` is the
 * chat's row (-1: not listed), in a list of `place`. `searching`: the list is a
 * query's, which a chat not loaded joins through its text, not by rising.
 */
export const applyStatus = <T extends ChatSummary>(
  items: readonly T[],
  index: number,
  e: Pick<ChatStatusEvent, 'status' | 'waitingFor' | 'sortAt'>,
  place: Pick<Place, 'kind'>,
  searching = false,
): StatusUpdate<T> => {
  const cur = items[index];
  const enters = ENTERS[place.kind];
  const byStatus = enters !== undefined;
  if (!cur) {
    // Needs you and Running take in a chat that starts waiting or working (an
    // unread one comes with `sessions.changed`); header updates of a chat
    // streaming elsewhere ask nothing.
    if (byStatus) return { refetch: e.status === enters };
    // The service puts `sortAt` only on the event of a rise.
    const last = items.at(-1);
    const rose = e.sortAt !== undefined && (!last || e.sortAt > sidebarTime(last));
    return rose && !searching ? { refetch: false, check: true } : { refetch: false };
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
 * active chats and the buckets it includes); the other places leave out the
 * `hidden` projects.
 */
export const mayList = (
  place: Place,
  chat: Pick<ChatSummary, 'projectId' | 'bucket'>,
  hidden: ReadonlySet<string> = new Set(),
): boolean => {
  if (place.kind !== 'project' && hidden.has(chat.projectId)) return false;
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

/**
 * The rises (`chat.status` `sortAt`) a list heard while its pages were asked
 * for. The service sends each rise once: an answer computed before it would
 * put the chat back at its old place until the next change, so the list
 * applies to the answer what it heard since that reload began.
 */
export class Raises {
  private readonly heard = new Map<string, { at: number; generation: number }>();

  /** A rise of the chat keyed `key` to `at`, heard during reload `generation`. */
  note(key: string, at: number, generation: number): void {
    const cur = this.heard.get(key);
    if (!cur || at > cur.at) this.heard.set(key, { at, generation });
  }

  /**
   * `items` (one page, in the stable order) with the rises heard since reload
   * `generation` began applied, in order again. Older ones are forgotten: the
   * answer has them.
   */
  apply<T extends ChatSummary>(items: T[], keyOf: (chat: T) => string, generation: number): T[] {
    for (const [key, r] of this.heard) if (r.generation < generation) this.heard.delete(key);
    let moved = false;
    const out = items.map((c) => {
      const r = this.heard.get(keyOf(c));
      if (!r || c.sortAt === undefined || r.at <= c.sortAt) return c;
      moved = true;
      return { ...c, sortAt: r.at, lastActivity: Math.max(c.lastActivity, r.at) };
    });
    return moved ? out.sort(compareChats) : out;
  }
}

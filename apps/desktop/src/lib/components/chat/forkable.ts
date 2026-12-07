import type { ChatItem } from '@threadgarden/protocol';

/**
 * The user messages a Codex fork can go through: those of turns that ended
 * without an error (a fork copies the whole turn). The scan resumes after the
 * last turn end it saw, so a growing chat rescans only its running turn; it
 * starts over when that turn end is no longer where it was (older items
 * loaded, the list replaced). The set is replaced only when it grows.
 */
export const forkableMessages = () => {
  let done = new Set<string>();
  let from = 0;
  let endId: string | undefined;
  return (items: readonly ChatItem[]): ReadonlySet<string> => {
    if (from > 0 && items[from - 1]?.id !== endId) {
      done = new Set();
      from = 0;
      endId = undefined;
    }
    let turn: string[] = [];
    let grown = false;
    for (let i = from; i < items.length; i++) {
      const item = items[i]!;
      if (item.kind === 'user' && !item.parentToolUseId) turn.push(item.id);
      else if (item.kind === 'result') {
        if (!item.isError && turn.length > 0) {
          if (!grown) done = new Set(done);
          grown = true;
          for (const id of turn) done.add(id);
        }
        turn = [];
        from = i + 1;
        endId = item.id;
      }
    }
    return done;
  };
};

import type { ChatItem } from '@threadgarden/protocol';

const nativeCommand = /^\s*\/(review|compact)(?:\s|$)/;

/**
 * A review command's local UUID never reaches Codex, and a goal can produce a
 * turn with no user message. Use a native reply in the chosen finished turn
 * for those forks and for /fork. Ordinary user-row forks keep their own id.
 */
export const codexForkTarget = (
  items: readonly ChatItem[],
  userId?: string,
): string | undefined => {
  let end: number;
  if (userId === undefined) {
    end = items.findLastIndex((item) => item.kind === 'result' && !item.isError);
  } else {
    const at = items.findIndex((item) => item.id === userId);
    const user = items[at];
    if (user?.kind !== 'user' || user.parentToolUseId || user.id.startsWith('peer:')) return;
    if (!nativeCommand.test(user.text)) return userId;
    end = items.findIndex((item, index) => index > at && item.kind === 'result');
  }
  const result = items[end];
  if (result?.kind !== 'result' || result.isError) return;
  let prompt: string | undefined;
  for (let i = end - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'result') break;
    if (item.id.startsWith('peer:')) continue;
    if (item.kind === 'assistantText' && !item.streaming && !item.parentToolUseId) return item.id;
    if (item.kind === 'compactBoundary') return item.id;
    if (item.kind === 'user' && !item.parentToolUseId && !nativeCommand.test(item.text))
      prompt ??= item.id;
  }
  return prompt;
};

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

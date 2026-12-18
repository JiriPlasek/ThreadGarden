import type { ChatItem } from '@threadgarden/protocol';

/**
 * What the agent wrote to the user in the turn that ends with the footer
 * `resultId`: the main thread's text since the turn end before it, as markdown.
 * No tool calls, thinking or subagent output. A message sent while the turn ran
 * does not cut it. Empty when the footer is not among `items`.
 */
export const turnText = (items: readonly ChatItem[], resultId: string): string => {
  const end = items.findLastIndex((item) => item.kind === 'result' && item.id === resultId);
  const parts: string[] = [];
  for (let i = end - 1; i >= 0; i--) {
    const item = items[i]!;
    if ('parentToolUseId' in item && item.parentToolUseId) continue;
    if (item.kind === 'result') break;
    if (item.kind === 'assistantText' && item.markdown.trim()) parts.push(item.markdown.trim());
  }
  return parts.reverse().join('\n\n');
};

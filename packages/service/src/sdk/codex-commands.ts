/** Commands executed by the app-server, rather than sent to the model as text. */
import type { SDKUserMessage, SlashCommand } from './adapter.js';

export const CODEX_COMMANDS: SlashCommand[] = [
  { name: 'compact', description: 'Compact the conversation context', argumentHint: '' },
];

/**
 * The command a message runs, when it starts with one of `CODEX_COMMANDS`.
 * Any other slash word (a path such as `/tmp is full`, a command Codex does not
 * run here) is text for the model.
 */
export const codexCommand = (message: SDKUserMessage): string | undefined => {
  const content = message.message.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content) && content[0]?.type === 'text'
        ? content[0].text
        : '';
  const name = /^\/([a-z][\w-]*)(?=\s|$)/i.exec(text.trim())?.[1];
  return CODEX_COMMANDS.some((command) => command.name === name) ? name : undefined;
};

export const isBareCompact = (message: SDKUserMessage): boolean => {
  const content = message.message.content;
  if (typeof content === 'string') return content.trim() === '/compact';
  return (
    Array.isArray(content) &&
    content.length === 1 &&
    content[0]?.type === 'text' &&
    content[0].text.trim() === '/compact'
  );
};

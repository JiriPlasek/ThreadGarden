/** Commands executed by the app-server, rather than sent to the model as text. */
import { CODEX_COMPACT_COMMAND, CODEX_REVIEW_COMMAND } from '@threadgarden/protocol';
import type { SDKUserMessage, SlashCommand } from './adapter.js';

export const CODEX_COMMANDS: SlashCommand[] = [CODEX_COMPACT_COMMAND, CODEX_REVIEW_COMMAND];

const commandText = (message: SDKUserMessage): string => {
  const content = message.message.content;
  if (typeof content === 'string') return content.trim();
  return content[0]?.type === 'text' ? content[0].text.trim() : '';
};

const hasAttachments = (message: SDKUserMessage): boolean => {
  const content = message.message.content;
  return !!message.inline_pastes?.length || (Array.isArray(content) && content.length !== 1);
};

/**
 * The command a message runs, when it starts with one of `CODEX_COMMANDS`.
 * Any other slash word (a path such as `/tmp is full`, a command Codex does not
 * run here) is text for the model.
 */
export const codexCommand = (message: SDKUserMessage): string | undefined => {
  const name = /^\/([a-z][\w-]*)(?=\s|$)/i.exec(commandText(message))?.[1];
  return CODEX_COMMANDS.some((command) => command.name === name) ? name : undefined;
};

export const isBareCompact = (message: SDKUserMessage): boolean =>
  !hasAttachments(message) && commandText(message) === '/compact';

type ReviewTarget =
  | { type: 'uncommittedChanges' }
  | { type: 'baseBranch'; branch: string }
  | { type: 'commit'; sha: string }
  | { type: 'custom'; instructions: string };

/** review/start takes exactly one target. Never silently discard an attachment or option. */
export const reviewTarget = (message: SDKUserMessage): ReviewTarget => {
  if (hasAttachments(message)) throw new Error('Send /review without attachments.');
  const instructions = commandText(message).slice('/review'.length).trim();
  if (!instructions) return { type: 'uncommittedChanges' };
  if (!instructions.startsWith('--')) return { type: 'custom', instructions };
  const [option, value, extra] = instructions.split(/\s+/);
  if (!extra && value && !value.startsWith('-')) {
    if (option === '--base') return { type: 'baseBranch', branch: value };
    if (option === '--commit' && /^[a-f\d]{4,64}$/i.test(value))
      return { type: 'commit', sha: value };
  }
  throw new Error(
    'Use /review, /review --base <branch>, /review --commit <sha> or /review <instructions>.',
  );
};

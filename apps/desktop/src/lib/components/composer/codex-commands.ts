import {
  CODEX_COMPACT_COMMAND,
  CODEX_REVIEW_COMMAND,
  CODEX_REVIEW_CAPABILITY,
  CODEX_CATALOG_CAPABILITY,
  CODEX_GOAL_CAPABILITY,
} from '@threadgarden/protocol';
import type { SlashCommand } from '#lib/state/interaction.svelte.js';
import type { Control, MenuCommand } from './commands';

const action = (
  name: string,
  control: Control,
  description: string,
  argumentHint = '',
): MenuCommand => ({ name, control, description, argumentHint });
const draft = (name: string, description: string, insert: string): MenuCommand => ({
  name,
  description,
  insert,
  argumentHint: '',
});
const disabled = (name: string, reason: string): MenuCommand => ({
  name,
  description: reason,
  unavailable: reason,
  argumentHint: '',
});

const common = [
  action('model', 'model', 'Choose the Codex model'),
  action('permissions', 'permissionMode', 'Choose the permission mode'),
  action('plan', 'plan', 'Enter plan mode, optionally with a request', '[prompt]'),
  draft('mention', 'Find a file in this folder', '@'),
  draft(
    'init',
    'Draft a request for project instructions',
    'Inspect this repository and draft a concise AGENTS.md with its build, test and contribution instructions. If one already exists, suggest improvements instead of overwriting it.',
  ),
];
const chatOnly = [
  action('effort', 'effort', 'Choose the reasoning effort'),
  action('reasoning', 'effort', 'Choose the reasoning effort'),
  action('status', 'status', 'Show model, permissions and context usage'),
  action('usage', 'usage', 'Show usage and rate limits'),
  action('diff', 'diff', 'Open Git to inspect changed files'),
  action('fork', 'fork', 'Fork through the last completed turn'),
  action('rename', 'rename', 'Rename this chat'),
  action('archive', 'archive', 'Archive this chat in Threadgarden'),
  action('new', 'new', 'Start a Codex chat in this folder'),
  action('clear', 'new', 'Start fresh in this folder and keep this chat in history'),
  action('resume', 'resume', 'Find and open another chat'),
  action('ps', 'activity', 'Show background terminals in Activity'),
  action('subagents', 'activity', 'Show subagents in Activity'),
  action('agents', 'activity', 'Show agents and tasks in Activity'),
  action('copy', 'copy', 'Copy the last completed reply'),
  action('pwd', 'pwd', 'Show the working directory'),
  action('cwd', 'pwd', 'Show the working directory'),
  action('login', 'login', 'Sign in to Codex on this machine'),
  action('logout', 'logout', 'Sign out of Codex on this machine after confirmation'),
  draft(
    'recap',
    'Draft a request for a recap without freeing context',
    'Summarize this conversation, including decisions, progress, open questions and next steps.',
  ),
];

const inventories = [
  action('mcp', 'mcp', 'List MCP servers and tools for this chat'),
  action('apps', 'apps', 'Browse available apps'),
  action('plugins', 'plugins', 'Browse installed plugins'),
  action('hooks', 'hooks', 'Inspect configured hooks'),
];

// CLI-only actions must never accidentally reach the model. Offer guidance on
// a matching search, keeping the initial list focused on usable commands.
// https://developers.openai.com/codex/cli/slash-commands/
const cliOnly = [
  'app',
  'approve',
  'btw',
  'cd',
  'config',
  'daemon',
  'daybreak',
  'debug-config',
  'delete',
  'exit',
  'experimental',
  'export',
  'fast',
  'feedback',
  'import',
  'keymap',
  'memories',
  'pet',
  'pets',
  'presets',
  'quit',
  'raw',
  'setup-default-sandbox',
  'side',
  'statusline',
  'theme',
  'title',
  'tui',
  'vim',
  'voice',
  'warnings',
  'worktree',
].map((name) => disabled(name, 'Use this command in the Codex CLI.'));
const stop = 'Open /ps to inspect and stop individual background terminals.';
const afterStart = 'Start a Codex chat first.';
const solo = 'Switch to solo Codex to use this command.';

export const codexCommands = (
  reported: readonly SlashCommand[],
  {
    existing,
    team,
    paired,
    capabilities,
  }: { existing: boolean; team: boolean; paired: boolean; capabilities: readonly string[] },
): MenuCommand[] => {
  // The service can add native commands. Local controls (especially sign-in)
  // win a name collision. Skills have a separate $ namespace.
  const native = reported.filter((c) => !c.skill);
  // Compaction predates command discovery in the UI. Keep it available while
  // a machine is connecting or listing skills, even when discovery fails.
  const catalog: MenuCommand[] = [
    CODEX_COMPACT_COMMAND,
    capabilities.includes(CODEX_REVIEW_CAPABILITY)
      ? CODEX_REVIEW_COMMAND
      : disabled('review', 'Connect to a machine that supports Codex reviews.'),
    ...native,
    ...common,
    capabilities.includes(CODEX_GOAL_CAPABILITY)
      ? action(
          'goal',
          'goal',
          'Show or set a goal. Setting or resuming starts work.',
          '[objective | edit | pause | resume | clear]',
        )
      : disabled('goal', 'Update the machine to manage Codex goals.'),
    reported.some((c) => c.skill)
      ? draft('skills', 'Choose a Codex skill', '$')
      : disabled('skills', 'No skills reported. Check that the chat is running.'),
    ...chatOnly,
    ...inventories.map((c) =>
      capabilities.includes(CODEX_CATALOG_CAPABILITY)
        ? c
        : disabled(c.name, 'Update the machine or use the Codex CLI.'),
    ),
  ];
  const byName = new Map(catalog.map((c) => [c.name, c]));
  for (const c of [
    ...cliOnly,
    disabled('ide', 'Use @ to mention files or Add to chat to share a selection.'),
    disabled('stop', stop),
    disabled('clean', stop),
  ])
    if (!byName.has(c.name)) byName.set(c.name, c);
  return [
    ...[...byName.values()].map((c) => {
      if (!existing && !common.includes(c) && c.name !== 'review')
        return disabled(c.name, afterStart);
      if (paired && (c.control === 'goal' || inventories.includes(c)))
        return disabled(c.name, 'Use an unpaired Codex chat for this command.');
      if (team && (!c.control || c.control === 'plan' || c.control === 'goal'))
        return disabled(c.name, solo);
      return c;
    }),
    ...(existing && !team
      ? reported.filter((c) => c.skill).map((c) => ({ ...c, prefix: '$' as const }))
      : []),
  ];
};

/** Match a whole command word. A path such as /status/test remains ordinary text. */
export const codexCommand = (
  value: string,
  commands: readonly MenuCommand[],
): MenuCommand | undefined => {
  const name = /^\/(\S+)/.exec(value)?.[1];
  if (!name) return undefined;
  return commands.find((c) => !c.prefix && c.name === name);
};

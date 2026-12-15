/**
 * Slash commands that only exist in Claude Code's terminal UI (ruling R25,
 * spec §6.4). Those with a matching Threadgarden control open it instead of being
 * sent; the others are listed as unavailable with the reason, and typing one
 * shows that notice instead of sending it as text. A command the SDK reports
 * as supported (`chat.commands`) always wins over this table.
 * Source: Claude Code's command reference (code.claude.com/docs/en/commands).
 */
import type { CodexCatalogKind } from '@threadgarden/protocol';
import type { SlashCommand } from '#lib/state/interaction.svelte.js';

/** Actions handled by the chat or the new-chat dialog. */
export type Control =
  | 'model'
  | 'effort'
  | 'permissionMode'
  | CodexCatalogKind
  | 'login'
  | 'logout'
  | 'plan'
  | 'goal'
  | 'diff'
  | 'activity'
  | 'status'
  | 'usage'
  | 'fork'
  | 'rename'
  | 'new'
  | 'resume'
  | 'pwd'
  | 'copy'
  | 'archive';

export type MenuCommand = SlashCommand & {
  /** Opens a Threadgarden control instead of being sent. */
  control?: Control;
  /** A Codex skill has its own namespace, even if a command has the same name. */
  prefix?: '$';
  /** Editable text for commands that prepare a prompt or open a picker. */
  insert?: string;
  /** Not available in Threadgarden; the reason shown. */
  unavailable?: string;
};

const mapped: MenuCommand[] = [
  {
    name: 'model',
    argumentHint: '',
    description: 'Choose the model (opens the model picker)',
    control: 'model',
  },
  {
    name: 'effort',
    argumentHint: '',
    description: 'Choose the effort level (opens the effort picker)',
    control: 'effort',
  },
  {
    name: 'permissions',
    argumentHint: '',
    description: 'Choose the permission mode (opens the permission mode picker)',
    control: 'permissionMode',
  },
  {
    name: 'mcp',
    argumentHint: '',
    description: 'Manage MCP servers (opens the MCP servers dialog)',
    control: 'mcp',
  },
  {
    name: 'login',
    argumentHint: '',
    description: 'Sign in to Claude (opens the sign-in for this machine)',
    control: 'login',
  },
  {
    name: 'logout',
    argumentHint: '',
    description: 'Sign out of Claude (on this machine, after asking)',
    control: 'logout',
  },
];

/**
 * Commands Threadgarden handles itself even when the SDK reports them (`/mcp`
 * is a terminal menu there, `/login` and `/logout` terminal flows).
 */
const ALWAYS_LOCAL = ['mcp', 'login', 'logout'];

const terminalOnly: [name: string, reason: string][] = [
  [
    'config',
    "Claude Code's terminal settings screen; edit settings.json, or Threadgarden's own settings",
  ],
  ['doctor', 'Run `claude doctor` in a terminal'],
  ['vim', 'Editor modes belong to the terminal prompt'],
  ['terminal-setup', 'Configures terminal keybindings; not needed in Threadgarden'],
  ['ide', 'IDE integration is a terminal feature'],
  ['resume', "Open the chat from Threadgarden's chat list or Ctrl/Cmd+K instead"],
  ['exit', 'Close the tab, or use End session in the chat header'],
  ['theme', 'Threadgarden follows its own theme setting'],
  ['statusline', 'Threadgarden shows model, context and cost in the chat header'],
  ['status', 'Threadgarden shows version, model and account in the chat header'],
  ['keybindings', "Terminal keyboard shortcuts; Threadgarden's shortcuts are fixed"],
  ['tui', 'Terminal rendering mode'],
  ['focus', 'Terminal view mode'],
  ['scroll-speed', 'Terminal scrolling setting'],
  ['rewind', 'Use "Fork from this message" on a message instead'],
  ['hooks', 'Interactive terminal menu; edit hooks in settings.json'],
  ['mobile', 'Terminal QR code; not available in Threadgarden'],
];

/** The Threadgarden-side table: mapped commands, then terminal-only ones. */
export const LOCAL_COMMANDS: readonly MenuCommand[] = [
  ...mapped,
  ...terminalOnly.map(([name, reason]) => ({
    name,
    argumentHint: '',
    description: reason,
    unavailable: reason,
  })),
];

// Claude Code reports its own supported commands. Codex has a separate catalog.
export const menuCommands = (reported: readonly SlashCommand[]): MenuCommand[] => {
  const shown = reported.filter((c) => !ALWAYS_LOCAL.includes(c.name));
  const known = new Set(shown.map((c) => c.name));
  return [...shown, ...LOCAL_COMMANDS.filter((c) => !known.has(c.name))];
};

/** A team's `/goal`: sent to the team, never run as either agent's own goal command. */
export const TEAM_GOAL: MenuCommand = {
  name: 'goal',
  argumentHint: '<objective>',
  description: 'Alternate Claude and Codex until both confirm the shared goal',
};

/** With shared goals (`enabled`), the team's `/goal` comes first in place of any other. */
export const withTeamGoal = (items: readonly MenuCommand[], enabled: boolean): MenuCommand[] =>
  enabled ? [TEAM_GOAL, ...items.filter((c) => c.name !== 'goal')] : [...items];

export const localCommand = (
  text: string,
  reported: readonly SlashCommand[],
): MenuCommand | null => {
  const name = /^\/([^\s/]+)/.exec(text.trim())?.[1];
  if (!name || (!ALWAYS_LOCAL.includes(name) && reported.some((c) => c.name === name))) return null;
  return LOCAL_COMMANDS.find((c) => c.name === name) ?? null;
};

export const unavailableNotice = (c: MenuCommand): string =>
  `/${c.name} is unavailable in Threadgarden: ${c.unavailable ?? ''}`;

/**
 * The warning of ending a chat's Claude Code process, shared by End session
 * (chat header) and "End this chat and archive it?" (v1.2 §3): ending stops a
 * running turn, the chat's background tasks (agents, a dev server), its loop
 * and its running `!` command.
 */
import { andList } from '#lib/state/lifecycle.svelte.js';

/** How the End session confirmation ends its description. */
export const END_SESSION_AFTER = 'the chat stays in your history and can be resumed.';

type Running = {
  busy: boolean;
  agentName?: string;
  tasks: number;
  listed: boolean;
  /** The chat has a `/loop` or scheduled prompts. */
  loop: boolean;
};

/** What the turn, the background tasks and the loop add to the warning, or null without any. */
const turnAndTasks = (o: Running, after: string): string | null => {
  const n = o.tasks;
  const tasks = `${n} background ${n === 1 ? 'task' : 'tasks'}`;
  const these = o.listed ? `the ${tasks} below` : tasks;
  if (o.busy) {
    const stops = ['the current turn', ...(n > 0 ? [these] : []), ...(o.loop ? ['its loop'] : [])];
    return `${o.agentName ?? 'Claude'} is still working in this chat. Ending stops ${andList(stops)}; ${after}`;
  }
  if (n > 0)
    return `This chat still runs ${these}${o.loop ? ' and a loop' : ''}. Ending the session stops them; ${after}`;
  return o.loop ? `This chat has a loop. Ending the session ends it; ${after}` : null;
};

/**
 * The description of the confirmation, or null when ending stops nothing
 * (no turn running, no background task, no loop, no `!` command). `listed`: the tasks
 * are listed below the description (known for a loaded chat; otherwise only
 * counted). `command`: a `!` command still running, named first.
 */
export const endSessionWarning = (
  o: Running & { after?: string; command?: string },
): string | null => {
  const after = o.after ?? END_SESSION_AFTER;
  const rest = turnAndTasks(o, after);
  if (o.command === undefined) return rest;
  // `after` alone starts a sentence here.
  const tail = rest ?? after.charAt(0).toUpperCase() + after.slice(1);
  return `\`! ${o.command}\` is still running; ending the session stops it. ${tail}`;
};

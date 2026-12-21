import { z } from 'zod';
import type { ChatItem } from './items.js';

/**
 * One entry of the agent's own to-do list: a task of Claude Code's task tools
 * (`TaskCreate`, `TaskUpdate`), or one todo of a `TodoWrite` list. Statuses are
 * kept as Claude Code wrote them (`pending`, `in_progress`, `completed`); the
 * app shows an unknown one as its raw text.
 */
export const ChecklistEntrySchema = z.object({
  /** Claude Code's task id (`"3"`); a todo's 1-based position in its list. */
  id: z.string(),
  subject: z.string(),
  description: z.string().optional(),
  /** What the spinner says while the entry is in progress ("Running tests"). */
  activeForm: z.string().optional(),
  status: z.string(),
  owner: z.string().optional(),
  /** Ids of the tasks that must be completed first. */
  blockedBy: z.array(z.string()),
});
export type ChecklistEntry = z.infer<typeof ChecklistEntrySchema>;

/**
 * The agent's to-do list as its tool calls left it. Both lists are kept, because
 * a chat can use both tools (Claude Code offers one or the other, by setting);
 * `showing` is the one the agent touched last.
 */
export const ChecklistSchema = z.object({
  tasks: z.array(ChecklistEntrySchema),
  todos: z.array(ChecklistEntrySchema),
  showing: z.enum(['tasks', 'todos']),
});
export type Checklist = z.infer<typeof ChecklistSchema>;

/**
 * The service has the `claudeTodoTools` setting and reports `todoTool` in a
 * chat's header: the app may offer to turn Claude Code's to-do tools on.
 */
export const TODO_TOOLS_CAPABILITY = 'todo-tools';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const id = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : undefined;
const ids = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(id).filter((x): x is string => x !== undefined) : [];

type Fold = {
  tasks: Map<string, ChecklistEntry>;
  todos: ChecklistEntry[];
  showing: 'tasks' | 'todos' | null;
};

/** `TaskCreate`'s answer names the id Claude Code gave the task. */
const CREATED = /^Task #(\S+) created/;
/**
 * One line of `TaskList`'s answer: `#3 [in_progress] Subject (owner) [blocked by #1, #2]`,
 * the owner and the blockers only when there are some.
 */
const LISTED = /^#(\S+) \[([a-z_]+)\] (.*)$/;
const LISTED_BLOCKERS = / \[blocked by ((?:#[^,\]\s]+)(?:, #[^,\]\s]+)*)\]$/;
const LISTED_OWNER = / \(([^()]+)\)$/;

/** A listed task's subject, owner and blockers, parted from the rest of its line. */
const listedTask = (rest: string): { subject: string; owner?: string; blockedBy: string[] } => {
  let subject = rest;
  const blockers = LISTED_BLOCKERS.exec(subject);
  if (blockers) subject = subject.slice(0, blockers.index);
  const owner = LISTED_OWNER.exec(subject);
  if (owner) subject = subject.slice(0, owner.index);
  return {
    subject,
    ...(owner ? { owner: owner[1]! } : {}),
    blockedBy: blockers ? blockers[1]!.split(', ').map((b) => b.slice(1)) : [],
  };
};

const create = (fold: Fold, input: Rec, resultText: string | undefined): void => {
  const taskId = CREATED.exec(resultText ?? '')?.[1];
  if (!taskId) return;
  const description = text(input.description);
  const activeForm = text(input.activeForm);
  fold.tasks.set(taskId, {
    id: taskId,
    subject: text(input.subject) ?? `Task #${taskId}`,
    ...(description ? { description } : {}),
    ...(activeForm ? { activeForm } : {}),
    status: 'pending',
    blockedBy: [],
  });
};

const update = (fold: Fold, input: Rec): void => {
  const taskId = id(input.taskId);
  if (!taskId) return;
  if (input.status === 'deleted') {
    fold.tasks.delete(taskId);
    return;
  }
  // A task this chat never saw made (its creation is outside what was read) still shows.
  const entry: ChecklistEntry = {
    ...(fold.tasks.get(taskId) ?? {
      id: taskId,
      subject: `Task #${taskId}`,
      status: 'pending',
      blockedBy: [],
    }),
  };
  for (const field of ['subject', 'description', 'activeForm', 'status', 'owner'] as const) {
    const value = text(input[field]);
    if (value !== undefined) entry[field] = value;
  }
  const blockedBy = ids(input.addBlockedBy).filter((b) => !entry.blockedBy.includes(b));
  if (blockedBy.length > 0) entry.blockedBy = [...entry.blockedBy, ...blockedBy];
  fold.tasks.set(taskId, entry);
  for (const blocked of ids(input.addBlocks)) {
    const other = fold.tasks.get(blocked);
    if (other && !other.blockedBy.includes(taskId)) {
      fold.tasks.set(blocked, { ...other, blockedBy: [...other.blockedBy, taskId] });
    }
  }
};

/**
 * `TaskList`'s answer is the whole list as Claude Code holds it: it wins over
 * what the calls before it said, and drops tasks deleted elsewhere. An answer
 * that isn't a list leaves the list as it was.
 */
const reconcile = (fold: Fold, resultText: string | undefined): void => {
  const lines = (resultText ?? '').trim().split('\n');
  const listed = lines.map((line) => LISTED.exec(line.trim()));
  const empty = /^No tasks/i.test(lines[0] ?? '');
  if (!empty && (listed.length === 0 || listed.some((m) => m === null))) return;
  const next = new Map<string, ChecklistEntry>();
  for (const m of empty ? [] : listed) {
    const [, taskId, status, rest] = m!;
    const known = fold.tasks.get(taskId!);
    next.set(
      taskId!,
      known
        ? { ...known, status: status! }
        : { id: taskId!, status: status!, ...listedTask(rest!) },
    );
  }
  fold.tasks = next;
};

const apply = (fold: Fold, item: ChatItem): void => {
  if (item.kind === 'todo') {
    // A subagent's TodoWrite is its own list, not the chat's: it would replace the main agent's.
    // Claude Code's task tools share one list across the session, so those count wherever they run.
    if (item.parentToolUseId) return;
    fold.todos = item.todos.map((t, i) => ({
      id: String(i + 1),
      subject: t.content,
      status: t.status,
      blockedBy: [],
    }));
    fold.showing = 'todos';
    return;
  }
  // Only what Claude Code confirmed: a call still running or refused changed nothing.
  if (item.kind !== 'toolCall' || item.status !== 'ok') return;
  const input = isRec(item.input) ? item.input : {};
  switch (item.name) {
    case 'TaskCreate':
      create(fold, input, item.resultText);
      break;
    case 'TaskUpdate':
      update(fold, input);
      break;
    case 'TaskList':
      reconcile(fold, item.resultText);
      break;
    default:
      return;
  }
  fold.showing = 'tasks';
};

/**
 * The agent's to-do list after `items`, applied in order on top of `base` (null
 * when the chat never used either tool). The service folds a chat's whole
 * history into `base` for `chat.open`; the app then folds the items it holds on
 * top. Those are a contiguous run of the newest items, which the base already
 * includes: applying them again ends in the same list, because each field takes
 * the last value written to it, and that write is among them whenever the
 * field changed in them at all.
 */
export const foldChecklist = (
  base: Checklist | null | undefined,
  items: readonly ChatItem[],
): Checklist | null => {
  const fold: Fold = {
    tasks: new Map((base?.tasks ?? []).map((t) => [t.id, t])),
    todos: base?.todos ?? [],
    showing: base?.showing ?? null,
  };
  for (const item of items) apply(fold, item);
  if (fold.showing === null) return null;
  return { tasks: [...fold.tasks.values()], todos: fold.todos, showing: fold.showing };
};

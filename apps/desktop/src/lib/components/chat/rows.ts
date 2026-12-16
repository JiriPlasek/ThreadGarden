import type { ChatItem, ShellRun } from '@threadgarden/protocol';

type Notice = Extract<ChatItem, { kind: 'system' }>;
type Approval = Extract<ChatItem, { kind: 'permissionRequest' }>;
export type ToolCallItem = Extract<ChatItem, { kind: 'toolCall' }>;
export type UnknownChatItem = Extract<ChatItem, { kind: 'unknown' }>;

/**
 * One row of the message list. Items started by a subagent ride along as
 * `children` of the Agent/Task call that started it; runs of unrecognised items
 * (R12) and of same-tool lookups ("Read 12 files") collapse into one row each.
 * `itemIds` lists every top-level item the row stands for (scroll anchoring).
 */
export type Row =
  | {
      kind: 'item';
      key: string;
      item: ChatItem;
      completions?: Notice[];
      approval?: Approval;
      children?: ChatItem[];
      itemIds: string[];
    }
  | { kind: 'unknownGroup'; key: string; items: UnknownChatItem[]; itemIds: string[] }
  | { kind: 'toolGroup'; key: string; name: string; items: ToolCallItem[]; itemIds: string[] };

/** The chat's `!` command, shown as a live terminal block (`withShell`). */
export type ShellRow = { kind: 'shell'; key: string; run: ShellRun; itemIds: string[] };

/** Tools that spawn a subagent: their children are grouped under them. */
export const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
/** Read-only lookups that read well as one row when repeated back to back. */
const GROUPABLE_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch']);

const parentOf = (it: ChatItem): string | null | undefined =>
  'parentToolUseId' in it ? it.parentToolUseId : undefined;

/**
 * Subagent descendants by the `toolUseId` of the call that started them, in
 * order. A nested subagent's items appear under every ancestor call, so a group
 * built from one call's list can nest its own subagents again.
 */
export const childrenByParent = (items: readonly ChatItem[]): Map<string, ChatItem[]> => {
  /** Spawner toolUseId → the spawner's own parent (null at the top level). */
  const spawners = new Map<string, string | null>();
  for (const it of items) {
    if (it.kind === 'toolCall' && SUBAGENT_TOOLS.has(it.name)) {
      spawners.set(it.toolUseId, it.parentToolUseId ?? null);
    }
  }
  const out = new Map<string, ChatItem[]>();
  for (const it of items) {
    let p = parentOf(it);
    for (let depth = 0; p && spawners.has(p) && depth < 32; depth++) {
      const list = out.get(p);
      if (list) list.push(it);
      else out.set(p, [it]);
      p = spawners.get(p);
    }
  }
  return out;
};

/**
 * True when nothing since the user's latest message shows progress on its
 * own: no streaming text, no running tool call (each has a spinner) and no
 * request waiting for an answer. Only main-thread items count: a subagent's
 * output sits inside its row, which shows the subagent's status. While a turn
 * works, a quiet tail means Claude is between outputs (thinking, or waiting on
 * the API) and nothing on screen says so.
 */
export const quietTail = (items: readonly ChatItem[]): boolean => {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (parentOf(it)) continue;
    if (it.kind === 'user') return true;
    if (it.kind === 'assistantText' && it.streaming) return false;
    if (it.kind === 'toolCall' && it.status === 'running') return false;
    if (it.kind === 'permissionRequest' && it.state === 'pending') return false;
  }
  return true;
};

/**
 * Groups `items` (in order) into rows. Items whose subagent call is not among
 * `items` (e.g. not paged in yet) stay at this level: nothing is ever dropped.
 */
export const buildRows = (
  items: readonly ChatItem[],
  providers?: ReadonlyMap<string, string>,
): Row[] => {
  const children = childrenByParent(items);
  const nested = new Set<string>();
  for (const list of children.values()) for (const c of list) nested.add(c.id);

  const rows: Row[] = [];
  for (const it of items) {
    if (nested.has(it.id)) continue;
    const prev = rows.at(-1);
    if (prev?.kind === 'item' && providers?.get(prev.item.id) === providers?.get(it.id)) {
      const first = prev.item;
      if (
        first.kind === 'system' &&
        it.kind === 'system' &&
        first.level === 'info' &&
        it.level === 'info' &&
        it.text === first.text &&
        /^Task completed(:|$)/.test(it.text)
      ) {
        (prev.completions ??= [first]).push(it);
        prev.itemIds.push(it.id);
        continue;
      }
      // Approval events have no tool ID. Only combine adjacent identical Bash inputs.
      if (
        first.kind === 'permissionRequest' &&
        first.variant === 'tool' &&
        first.state === 'allowed' &&
        first.toolName === 'Bash' &&
        it.kind === 'toolCall' &&
        it.name === 'Bash' &&
        !parentOf(it) &&
        first.input &&
        typeof first.input === 'object' &&
        'command' in first.input &&
        typeof first.input.command === 'string' &&
        JSON.stringify(first.input) === JSON.stringify(it.input)
      ) {
        rows[rows.length - 1] = {
          kind: 'item',
          key: it.id,
          item: it,
          approval: first,
          itemIds: [first.id, it.id],
        };
        continue;
      }
    }
    if (it.kind === 'unknown') {
      if (prev?.kind === 'unknownGroup') {
        prev.items.push(it);
        prev.itemIds.push(it.id);
        continue;
      }
      if (prev?.kind === 'item' && prev.item.kind === 'unknown') {
        rows[rows.length - 1] = {
          kind: 'unknownGroup',
          key: `unknown:${prev.item.id}`,
          items: [prev.item, it],
          itemIds: [prev.item.id, it.id],
        };
        continue;
      }
    }
    if (it.kind === 'toolCall' && GROUPABLE_TOOLS.has(it.name)) {
      if (prev?.kind === 'toolGroup' && prev.name === it.name) {
        prev.items.push(it);
        prev.itemIds.push(it.id);
        continue;
      }
      if (prev?.kind === 'item' && prev.item.kind === 'toolCall' && prev.item.name === it.name) {
        rows[rows.length - 1] = {
          kind: 'toolGroup',
          key: `group:${prev.item.id}`,
          name: it.name,
          items: [prev.item, it],
          itemIds: [prev.item.id, it.id],
        };
        continue;
      }
    }
    const kids = it.kind === 'toolCall' ? children.get(it.toolUseId) : undefined;
    rows.push(
      kids
        ? { kind: 'item', key: it.id, item: it, children: kids, itemIds: [it.id] }
        : { kind: 'item', key: it.id, item: it, itemIds: [it.id] },
    );
  }
  return rows;
};

/**
 * Adds the chat's `!` command to `rows`. Once its lines are in the chat
 * (`run.entryId` is among `itemIds`) the block sits right after the `! command`
 * line and the output entry (`run.outputId`, else `<entryId>:out`) is hidden: the
 * block shows it. Until then, or when the run ended without being appended, the
 * block comes last.
 */
export const withShell = <R extends Row | { kind: 'taskSummary'; key: string; itemIds: string[] }>(
  rows: readonly R[],
  run: ShellRun,
  itemIds: readonly string[],
): (R | ShellRow)[] => {
  const block: ShellRow = { kind: 'shell', key: `shell:${run.runId}`, run, itemIds: [] };
  const entry = run.entryId;
  if (entry === undefined || !itemIds.includes(entry)) return [...rows, block];
  const out = run.outputId ?? `${entry}:out`;
  /** The row of item `id` (Turns' task summaries are never one). */
  const isItem = (r: R, id: string): boolean =>
    r.kind === 'item' && 'item' in r && r.item.id === id;
  const shown = rows.filter((r) => !isItem(r, out));
  const i = shown.findIndex((r) => isItem(r, entry));
  if (i < 0) return [...shown, block];
  return [...shown.slice(0, i + 1), block, ...shown.slice(i + 1)];
};

<script lang="ts">
  import type {
    ChatItem,
    ChatTask,
    Checklist,
    QueuedMessage,
    ShellRun,
  } from '@threadgarden/protocol';
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import HistoryIcon from '@lucide/svelte/icons/history';
  import ActionTooltip from '#lib/components/ActionTooltip.svelte';
  import { isPhone } from '#lib/native.js';
  import { sizeText } from '#lib/files/paths.js';
  import { bytesText } from '#lib/format/machine-usage.js';
  import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
  import XIcon from '@lucide/svelte/icons/x';
  import { onDestroy, untrack } from 'svelte';
  import { copyMarkdownSelection } from '#lib/markdown-copy.js';
  import type { ListMemory, TurnScroll } from '#lib/state/chats.svelte.js';
  import type { ShellOutput } from '#lib/state/shell-output.js';
  import { setChatActions, type RequestActions } from './context';
  import { elapsed } from './format';
  import ItemBoundary from './items/ItemBoundary.svelte';
  import ItemView from './items/ItemView.svelte';
  import ShellBlock from './items/ShellBlock.svelte';
  import ToolGroup from './items/ToolGroup.svelte';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import { agentNameOf, type Runtime } from '#lib/runtime.js';
  import UnknownItem from './items/UnknownItem.svelte';
  import UserItem from './items/UserItem.svelte';
  import { buildRows, quietTail, withShell, type Row, type ShellRow } from './rows';
  import {
    buildConciseRows,
    groupConciseTurns,
    type ConciseRow,
    type ConciseTurn as TurnRow,
  } from './concise';
  import ConciseTurn from './ConciseTurn.svelte';
  import { turnText } from './turn-text';
  import CompletedTask from './CompletedTask.svelte';
  import { captureAnchor, computeOffsets, restoreAnchor, visibleRange } from './virtual';

  /**
   * The chat's messages as a variable-height virtual list. Rows are measured
   * (synchronously after each render, and by a ResizeObserver for later growth);
   * unmeasured rows use an estimate. While the user is at the bottom the list
   * sticks there (streaming); otherwise the row at the top of the viewport stays
   * put when rows above it are measured or older items are prepended. Near the
   * top it asks for older items. While a turn works with nothing on screen
   * moving (`quietTail`), a row after the conversation says Claude is being
   * waited for.
   *
   * Messages Claude has not read yet (`queued`) follow the conversation (and
   * the waiting row), greyed out, as the terminal shows them. Each has its
   * message's id as its row key, so when Claude reads it and it joins `items`
   * (last, at that moment) the same row just stops being greyed. With
   * `onWithdraw` each has a Remove button. They are not transcript items, so
   * they never decide whether Claude is being waited for.
   *
   * With `concise` it is Turns: each user message, then one bounded box with
   * the replies up to the next (`ConciseTurn`, a virtual list of its own),
   * then the line that ended the turn.
   */
  type QueuedRow = { kind: 'queued'; key: string; message: QueuedMessage; itemIds: string[] };
  type WaitingRow = { kind: 'waiting'; key: string; itemIds: string[] };
  type ListRow = ConciseRow | TurnRow | ShellRow | WaitingRow | QueuedRow;

  /** The chat's `!` command: shown as a live terminal block (see `withShell`). */
  type ShellProps = {
    run: ShellRun;
    output: ShellOutput;
    machineName: string;
    home: string;
    local: boolean;
    hardWraps: boolean;
    autofocus?: boolean;
    onInput: (data: string) => void;
    onResize: (size: { cols: number; rows: number }) => void;
    onStop: () => void;
  };

  let {
    items,
    providers,
    agentName = 'Claude',
    concise = false,
    teamQueue = false,
    queued = [],
    hasMore = false,
    loadingOlder = false,
    onLoadOlder,
    historyBytes = null,
    whole = null,
    onLoadWhole,
    onStopWhole,
    onFork,
    canFork,
    onSignIn,
    onWithdraw,
    requests,
    coordinatorTask = false,
    requestsDocked = false,
    dockedId,
    tasks = [],
    checklist = null,
    working = false,
    memory,
    fallbackHeight = 600,
    overscan = 6,
    stickRequests = 0,
    shell,
  }: {
    items: readonly ChatItem[];
    providers?: ReadonlyMap<string, Runtime> | undefined;
    agentName?: string;
    concise?: boolean;
    /** Messages sent while Claude worked that it has not read yet, oldest first. */
    teamQueue?: boolean;
    queued?: readonly QueuedMessage[];
    hasMore?: boolean;
    loadingOlder?: boolean;
    onLoadOlder?: () => void;
    /** The size of the chat's saved history, for "Load whole chat"; null when not known. */
    historyBytes?: number | null;
    /** The whole chat is being loaded: how much of it is (0 to 1), once known. */
    whole?: { done: number | null } | null;
    onLoadWhole?: () => void;
    onStopWhole?: () => void;
    onFork?: (itemId: string) => void;
    /** Whether a user message offers fork; absent, every one with `onFork` does. */
    canFork?: (itemId: string) => boolean;
    /** Opens the sign-in for the chat's machine (the sign-in line's button). */
    onSignIn?: () => void;
    /** Removes a queued message before Claude reads it (by its id). */
    onWithdraw?: (messageId: string) => void;
    /** Answers permission requests, questions and plans (cards are read-only without it). */
    requests?: RequestActions;
    /** Waiting requests are answered in the composer's place: the list shows a line for each. */
    coordinatorTask?: boolean;
    requestsDocked?: boolean;
    dockedId?: string;
    /** The chat's tasks: a subagent row shows its task's status (a background agent outlives its call). */
    tasks?: readonly ChatTask[];
    /** The agent's to-do list: a TaskUpdate row names the task it changed. */
    checklist?: Checklist | null;
    /** A turn of a chat Threadgarden runs is in progress (status `working`). */
    working?: boolean;
    /** Heights and scroll position to resume from (kept per chat across tab switches). */
    memory?: ListMemory;
    /** Viewport height used until the real one is measured (and in tests). */
    fallbackHeight?: number;
    overscan?: number;
    /** Each change jumps to the bottom and follows new output again (`ChatsState.stickToBottom`). */
    stickRequests?: number;
    /** The chat's `!` command, when it has one to show. */
    shell?: ShellProps;
  } = $props();

  /** Within this distance of the bottom the list sticks to new output. */
  const STICK_PX = 8;
  /** At most what appears or goes away under the list at once (`pulled`). */
  const RESIZE_PULL_PX = 200;
  /** Within this distance of the top older items are requested. */
  const LOAD_OLDER_PX = 800;
  /** From this size on, loading a whole chat is worth a warning. */
  const BIG_HISTORY_BYTES = 64 * 1024 * 1024;
  /** Not a big one on the phone: it has the least memory, and no hover to show the warning. */
  const wholeOffered = $derived(!isPhone || (historyBytes ?? 0) < BIG_HISTORY_BYTES);
  const historySize = $derived(
    historyBytes === null
      ? ''
      : historyBytes >= 1024 ** 3
        ? bytesText(historyBytes)
        : sizeText(historyBytes),
  );
  const wholeHint = $derived.by(() => {
    if (historyBytes === null) return 'Loads every earlier message of this chat.';
    const size = `Its saved history is ${historySize}`;
    return historyBytes < BIG_HISTORY_BYTES
      ? `Loads every earlier message of this chat. ${size}.`
      : `Loads every earlier message of this chat. ${size}: this can take a minute or more and a lot of memory, and the app may get slow. Scrolling up loads it part by part instead.`;
  });

  const taskByToolUse = $derived(
    new Map(tasks.flatMap((t) => (t.toolUseId === undefined ? [] : [[t.toolUseId, t] as const]))),
  );

  const subjectByTask = $derived(new Map((checklist?.tasks ?? []).map((t) => [t.id, t.subject])));

  const taskId = $derived(
    coordinatorTask && !hasMore
      ? items.find((i) => i.kind === 'user' && !i.parentToolUseId)?.id
      : undefined,
  );
  setChatActions({
    get coordinatorTaskId() {
      return taskId;
    },
    get agentName() {
      return agentName;
    },
    get fork() {
      return onFork;
    },
    get canFork() {
      return canFork;
    },
    get signIn() {
      return onSignIn;
    },
    get requests() {
      return requests;
    },
    get requestsDocked() {
      return requestsDocked;
    },
    taskOf: (toolUseId) => taskByToolUse.get(toolUseId),
    taskSubject: (taskId) => subjectByTask.get(taskId),
    turnText: (resultId) => turnText(items, resultId),
  });

  const mem: ListMemory = untrack(() => memory) ?? {
    heights: new Map(),
    stick: true,
    anchor: null,
  };

  /** Chat's rows; Turns builds its own from the main thread (`buildConciseRows`). */
  // The active card is fixed below the transcript. Keep other pending requests in order.
  const visibleItems = $derived(
    dockedId
      ? items.filter(
          (it) =>
            it.kind !== 'permissionRequest' || it.state !== 'pending' || it.requestId !== dockedId,
        )
      : items,
  );
  const chatRows: Row[] = $derived(concise ? [] : buildRows(visibleItems, providers));
  const contentRows: ConciseRow[] = $derived(
    concise ? buildConciseRows(visibleItems, tasks, hasMore) : chatRows,
  );

  /**
   * Turns' rows. Each box keeps its key, so its height, scroll and the list's
   * anchor survive older pages and streaming; the memory of boxes and open task
   * summaries that are gone is dropped. A new box follows its newest reply when
   * it is the last one and the list follows new output.
   */
  const turnRows = $derived.by(() => {
    if (!concise) return [];
    const grouped = groupConciseTurns(
      shell
        ? withShell(
            contentRows,
            shell.run,
            items.map((it) => it.id),
            hasMore,
          )
        : contentRows,
      mem.turnKeys,
    );
    mem.turnKeys = grouped.keys;
    const scrolls = mem.turnScroll ?? new Map<string, TurnScroll>();
    const boxes = grouped.rows.filter((r): r is TurnRow => r.kind === 'turn');
    const last = boxes.at(-1)?.key;
    mem.turnScroll = new Map(
      boxes.map((b) => [
        b.key,
        scrolls.get(b.key) ?? { stick: b.key === last && mem.stick, anchor: null },
      ]),
    );
    if (mem.openTasks?.size) {
      const shown = new Set(boxes.flatMap((b) => b.rows.map((r) => r.key)));
      for (const key of mem.openTasks) if (!shown.has(key)) mem.openTasks.delete(key);
    }
    return grouped.rows;
  });

  let viewport = $state<HTMLDivElement | null>(null);
  let content = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let measuredHeight = $state(0);
  /** Bumped whenever `mem.heights` changes (the map itself is not reactive). */
  let version = $state(0);
  /** Mirrors `mem.stick` for the "jump to latest" button. */
  let stuck = $state(mem.stick);

  // ---- waiting for Claude ----

  /** How long the tail must stay quiet before the row shows: none between back-to-back outputs. */
  const WAITING_DELAY_MS = 400;
  const WAITING_ROW: WaitingRow = { kind: 'waiting', key: 'tg:waiting', itemIds: [] };

  const quiet = $derived(
    working &&
      quietTail(concise ? contentRows.flatMap((r) => (r.kind === 'item' ? [r.item] : [])) : items),
  );
  /** When the tail went quiet; the row shows once WAITING_DELAY_MS have passed. */
  let quietSince = $state<number | null>(null);
  let waitingShown = $state(false);
  let now = $state(Date.now());
  $effect(() => {
    if (!quiet) {
      quietSince = null;
      waitingShown = false;
      return;
    }
    quietSince = Date.now();
    const show = setTimeout(() => {
      now = Date.now();
      waitingShown = true;
    }, WAITING_DELAY_MS);
    const tick = setInterval(() => (now = Date.now()), 1000);
    return () => {
      clearTimeout(show);
      clearInterval(tick);
    };
  });
  const waitedFor = $derived(quietSince === null ? 0 : now - quietSince);

  // The user item and the queued list arrive in separate updates, so for a
  // moment a message Claude has read can be in both: it is the user item then
  // (two rows with one key would throw `each_key_duplicate`).
  const read = $derived(new Set(queued.length ? items.map((it) => it.id) : []));
  // The waiting row sits between the conversation and the queued messages: it is
  // about the turn in progress, which they wait behind.
  const rows: ListRow[] = $derived([
    ...(concise
      ? turnRows
      : shell
        ? withShell(
            chatRows,
            shell.run,
            items.map((it) => it.id),
            hasMore,
          )
        : chatRows),
    ...(waitingShown ? [WAITING_ROW] : []),
    ...queued
      .filter((message) => !read.has(message.id))
      .map((message): QueuedRow => ({
        kind: 'queued',
        key: message.id,
        message,
        itemIds: [message.id],
      })),
  ]);
  /**
   * Anchors name a row by its first item id: stable when runs grow or regroup.
   * A Turns box by its key, which it keeps when an older page adds replies.
   */
  const anchorKeys = $derived(
    rows.map((r) => (r.kind === 'turn' ? r.key : (r.itemIds[0] ?? r.key))),
  );
  const rowOfItem = $derived.by(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => {
      m.set(r.key, i);
      r.itemIds.forEach((id) => m.set(id, i));
    });
    return m;
  });
  /** Like `rowOfItem`, plus the subagent items nested inside a row (built on demand). */
  const rowShowing = (itemId: string): number | undefined => {
    const top = rowOfItem.get(itemId);
    if (top !== undefined) return top;
    const i = rows.findIndex(
      (r) => r.kind === 'item' && r.children?.some((c) => c.id === itemId) === true,
    );
    return i < 0 ? undefined : i;
  };

  const userHeight = (text: string): number =>
    44 + 20 * Math.min(20, Math.floor(text.length / 110));

  /** A reply in a Turns box, with its wrapper's padding (`ConciseTurn`). */
  const replyEstimate = (row: ConciseRow): number => estimate(row) + 8;
  const replyHeight = (row: ConciseRow): number =>
    mem.heights.get(`in:${row.key}`) ?? replyEstimate(row);

  const estimate = (row: ListRow): number => {
    if (row.kind === 'queued') return userHeight(row.message.text) + 16;
    if (row.kind === 'turn')
      // The box (at most 20rem) and the row's padding.
      return (
        Math.min(
          320,
          row.rows.reduce((height, child) => height + replyHeight(child), 0),
        ) + 8
      );
    if (row.kind === 'taskSummary') return 28;
    if (row.kind === 'shell')
      // Title and footer, and a few lines of output (the block follows its content).
      return 60 + 17 * 3 + 16;
    if (row.kind !== 'item') return 28;
    const it = row.item;
    switch (it.kind) {
      case 'user':
        // And the line below it that says when it was sent.
        return userHeight(it.text) + (it.ts ? 18 : 0);
      case 'assistantText':
        return 32 + 21 * Math.min(120, Math.ceil(it.markdown.length / 110));
      case 'todo':
        return 52 + 22 * it.todos.length;
      case 'toolCall':
        return row.children ? 40 : 28;
      case 'system':
        return 40;
      default:
        return 30;
    }
  };

  const offsets = $derived.by(() => {
    void version;
    return computeOffsets(rows.length, (i) => {
      const row = rows[i]!;
      return mem.heights.get(row.key) ?? estimate(row);
    });
  });
  const total = $derived(offsets[rows.length] ?? 0);
  const height = $derived(measuredHeight || fallbackHeight);
  const range = $derived(visibleRange(offsets, scrollTop, height, overscan));
  const windowed = $derived(rows.slice(range[0], range[1]));

  // ---- scrolling ----

  /** The scrollTop we set last: its scroll event is ours, not the user's. */
  let expected = -1;

  const maxScroll = (): number => Math.max(0, total - height);

  const setScroll = (y: number): void => {
    const top = Math.round(Math.min(maxScroll(), Math.max(0, y)));
    if (viewport && Math.abs(viewport.scrollTop - top) >= 1) viewport.scrollTop = top;
    expected = viewport ? viewport.scrollTop : top;
    scrollTop = expected;
  };

  const remember = (): void => {
    mem.anchor = captureAnchor(anchorKeys, offsets, scrollTop);
  };

  const maybeLoadOlder = (): void => {
    if (hasMore && !loadingOlder && scrollTop < LOAD_OLDER_PX) onLoadOlder?.();
  };

  /**
   * Within STICK_PX of the bottom, with the view at `top`. The viewport's own
   * height, not `height`: when the list grows taller (a line under it goes
   * away), the browser pulls the scroll back at once, and its scroll event comes
   * before the ResizeObserver behind `height` reports it. Judged by the old
   * height, that pull reads as the user scrolling up and following would stop.
   */
  const nearBottom = (top: number): boolean =>
    total - (top + (viewport?.clientHeight || height)) <= STICK_PX;

  /**
   * A small move up in a frame in which the list's height changed is the browser's,
   * not the user's. After a send, a line under the list goes away and a panel comes:
   * the list grows, which pulls the scroll back, and shrinks before anything is
   * reported, so by neither height is the view at the bottom. (A wheel turned up
   * stops following by itself, and any other scroll goes on in the next frame.)
   */
  const pulled = (moved: number): boolean =>
    moved < 0 &&
    moved > -RESIZE_PULL_PX &&
    !!viewport?.clientHeight &&
    Math.abs(viewport.clientHeight - height) >= 1;

  /** Where the anchored row puts the view now; null if there is none. */
  const anchored = (): number | null =>
    mem.anchor ? restoreAnchor(mem.anchor, (id) => rowOfItem.get(id) ?? -1, offsets) : null;

  /**
   * How far the user scrolled since the last scroll event. The browser sends
   * that event with the next frame, and an update can come first (a message
   * leaving the queue). 0 for a hidden list, which reads 0.
   */
  const unreported = (): number => {
    if (!viewport || viewport.clientHeight === 0) return 0;
    const moved = viewport.scrollTop - scrollTop;
    return Math.abs(moved) >= 1 ? moved : 0;
  };

  /** The view is at the end of what is drawn, where the browser pulls it when that shrinks. */
  const atEnd = (): boolean =>
    viewport !== null && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;

  /** Puts the view back where it belongs after rows or heights changed. */
  const reposition = (): void => {
    const moved = unreported();
    // A scroll not reported yet is kept, not undone, counted from where the view
    // belongs now. At the bottom while following, it's the browser pulling the
    // scroll back (the list got shorter), or the user staying there.
    if (
      moved !== 0 &&
      !(mem.stick && (atEnd() || nearBottom(scrollTop + moved) || pulled(moved)))
    ) {
      setScroll((anchored() ?? scrollTop) + moved);
      mem.stick = nearBottom(scrollTop);
      stuck = mem.stick;
      remember();
    } else if (mem.stick) {
      setScroll(maxScroll());
      remember();
    } else if (mem.anchor) {
      const y = anchored();
      if (y === null) remember();
      else setScroll(y);
    }
    maybeLoadOlder();
  };

  const onscroll = (): void => {
    if (!viewport) return;
    const top = viewport.scrollTop;
    if (Math.abs(top - expected) < 1) return;
    expected = -1;
    const kept = mem.stick && pulled(top - scrollTop);
    scrollTop = top;
    mem.stick = kept || nearBottom(top);
    stuck = mem.stick;
    remember();
    maybeLoadOlder();
  };

  const onwheel = (e: WheelEvent): void => {
    // A Turns box that can still scroll up takes the wheel itself: the list stays put.
    const box = e.target instanceof Element ? e.target.closest('[data-turn-scroll]') : null;
    if (box && box.scrollTop > 0) return;
    // Scrolling up while output streams in must win over sticking to the bottom.
    if (e.deltaY < 0 && mem.stick && maxScroll() > 0) {
      mem.stick = false;
      stuck = false;
      remember();
    }
  };

  export const scrollToBottom = (): void => {
    mem.stick = true;
    stuck = true;
    setScroll(maxScroll());
    remember();
  };

  /** The row key briefly highlighted after `scrollToItem`. */
  let flashed = $state<string | null>(null);
  /** In Turns, the item `scrollToItem` showed: its box scrolls to it (a new `seq` asks again). */
  let revealed = $state<{ itemId: string; seq: number } | null>(null);
  let revealSeq = 0;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;

  /** The reply in `turn` that shows the revealed item, if it is there. */
  const revealIn = (turn: TurnRow): { key: string; seq: number } | null => {
    if (!revealed) return null;
    const { itemId, seq } = revealed;
    const reply = turn.rows.find((r) => r.key === itemId || r.itemIds.includes(itemId));
    return reply ? { key: reply.key, seq } : null;
  };

  /**
   * Scrolls so the row showing `itemId` (or the subagent call it is nested
   * under) is at the top, and stops following new output. Returns false, and
   * leaves the view alone, when the item is not among the loaded items.
   */
  export const scrollToItem = (itemId: string): boolean => {
    const row = rowShowing(itemId);
    if (row === undefined) return false;
    mem.stick = false;
    stuck = false;
    setScroll(offsets[row] ?? 0);
    remember();
    maybeLoadOlder();
    flashed = rows[row]!.key;
    revealed = { itemId, seq: ++revealSeq };
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashed = null;
      revealed = null;
    }, 1200);
    return true;
  };

  /** Sticks to the bottom (v1.1 §5); the same as "Jump to latest". */
  export const stickToBottom = scrollToBottom;

  let stickSeen = untrack(() => stickRequests);
  $effect(() => {
    const n = stickRequests;
    if (n === stickSeen) return;
    stickSeen = n;
    untrack(scrollToBottom);
  });

  // ---- measuring ----

  const setHeight = (key: string, h: number): boolean => {
    if (!(h > 0) || Math.abs((mem.heights.get(key) ?? -1) - h) < 0.5) return false;
    mem.heights.set(key, h);
    return true;
  };

  /** Measures the rendered rows now (before paint); true if any height changed. */
  const measureWindow = (): boolean => {
    if (!content) return false;
    let changed = false;
    for (const el of content.children) {
      const key = (el as HTMLElement).dataset.row;
      if (key !== undefined) changed = setHeight(key, el.getBoundingClientRect().height) || changed;
    }
    return changed;
  };

  // Later size changes (expanding a row, streamed text, images) arrive from a
  // ResizeObserver and are applied on the next frame: changing layout inside its
  // callback would trigger "loop completed with undelivered notifications".
  const pending = new Map<string, number>();
  let frame = 0;
  const nextFrame = (cb: () => void): number =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(cb)
      : (setTimeout(cb, 16) as unknown as number);

  const applyPending = (): void => {
    frame = 0;
    let changed = false;
    for (const [key, h] of pending) changed = setHeight(key, h) || changed;
    pending.clear();
    if (changed) version++;
  };

  const observer =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          for (const e of entries) {
            const el = e.target as HTMLElement;
            const key = el.dataset.row;
            if (key === undefined) continue;
            const h = e.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
            pending.set(key, h);
          }
          if (pending.size > 0 && !frame) frame = nextFrame(applyPending);
        })
      : null;

  const observe = (el: HTMLElement) => {
    observer?.observe(el);
    return () => observer?.unobserve(el);
  };

  onDestroy(() => {
    clearTimeout(flashTimer);
    observer?.disconnect();
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
  });

  // After every render of a new window, row set or height: measure what is on
  // screen, then restore the scroll position. Runs before the browser paints.
  $effect(() => {
    void offsets;
    void height;
    void range;
    void viewport;
    untrack(() => {
      if (measureWindow()) {
        version++;
        return;
      }
      reposition();
    });
  });
</script>

{#snippet conciseItem(row: ConciseRow)}
  {#if row.kind === 'taskSummary'}
    {@const key = row.key}
    <!-- Its open state is kept while it is scrolled out of its box. -->
    <CompletedTask
      task={row.task}
      open={mem.openTasks?.has(key) ?? false}
      onToggle={(open) => {
        mem.openTasks ??= new Set();
        if (open) mem.openTasks.add(key);
        else mem.openTasks.delete(key);
      }}
    />
  {:else if row.kind === 'item'}
    {@const provider = providers?.get(row.item.id)}
    {#if provider && row.item.kind === 'user' && !row.item.parentToolUseId}
      <div class="text-muted-foreground mb-1 flex items-center gap-1.5 text-xs font-medium">
        <ProviderIcon codex={provider === 'codex'} decorative /> To {agentNameOf(provider)}
      </div>
    {/if}
    {#if row.completions}
      <details class="text-muted-foreground text-xs">
        <summary class="hover:text-foreground cursor-pointer py-1"
          >{row.completions.length} tasks completed · {row.item.kind === 'system'
            ? row.item.text.replace(/^Task completed:? */, '')
            : ''}</summary
        >
        {#each row.completions as notice (notice.id)}
          <ItemView item={notice} />
        {/each}
      </details>
    {:else}
      <ItemView item={row.item} children={row.children} approval={row.approval} />
    {/if}
  {:else if row.kind === 'unknownGroup'}
    <ItemBoundary item={row.items}><UnknownItem items={row.items} /></ItemBoundary>
  {:else}
    <ItemBoundary item={row.items}><ToolGroup name={row.name} items={row.items} /></ItemBoundary>
  {/if}
{/snippet}

<div class="relative flex min-h-0 flex-1 flex-col">
  <!-- Never a horizontal scrollbar: a row wider than the list would show one only while
       it is rendered, and the scrollbar moves the bottom, so following the bottom could
       render and unrender that row forever (effect_update_depth_exceeded). -->
  <div
    bind:this={viewport}
    bind:clientHeight={measuredHeight}
    {onscroll}
    {onwheel}
    data-viewport
    role="region"
    aria-label="Messages"
    oncopy={copyMarkdownSelection}
    tabindex="-1"
    class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto outline-none [overflow-anchor:none]"
  >
    <div class="relative" style:height="{total}px">
      <div
        bind:this={content}
        class="absolute inset-x-0 top-0"
        style:transform="translateY({offsets[range[0]] ?? 0}px)"
      >
        {#each windowed as row, i (row.key)}
          <div
            class:pt-3={row.kind === 'item' && row.item.kind === 'user'}
            data-row={row.key}
            data-top={offsets[range[0] + i]}
            data-flash={row.key === flashed || undefined}
            class="mx-auto max-w-4xl rounded-md px-4 py-1 transition-colors duration-700 data-flash:bg-amber-500/10"
            {@attach observe}
          >
            {#if row.kind === 'turn'}
              <div data-concise-turn>
                <ConciseTurn
                  rows={row.rows}
                  item={conciseItem}
                  label={row.label}
                  memory={mem.turnScroll?.get(row.key) ?? { stick: false, anchor: null }}
                  heights={mem.heights}
                  estimate={replyEstimate}
                  reveal={revealIn(row)}
                />
              </div>
            {:else if row.kind === 'taskSummary' || row.kind === 'item'}
              {@render conciseItem(row)}
            {:else if row.kind === 'waiting'}
              <div
                class="text-muted-foreground flex items-center gap-1.5 px-2 py-1 text-xs"
                role="status"
                aria-label="Waiting for {agentName}"
              >
                <LoaderCircleIcon class="size-4 shrink-0 animate-spin" aria-hidden="true" />
                <span>Waiting for {agentName}…</span>
                {#if waitedFor >= 1000}
                  <span class="tabular-nums" aria-hidden="true">{elapsed(waitedFor)}</span>
                {/if}
              </div>
            {:else if row.kind === 'queued'}
              <!-- Sent, not read yet: greyed out, and no fork (the transcript does not have it). -->
              <div role="group" aria-label="Queued message" data-queued-message>
                <div
                  class="opacity-50"
                  title={teamQueue
                    ? 'Queued for the next available team turn'
                    : `Queued: ${agentName} reads this ${agentName === 'Codex' ? 'when the current turn ends' : 'at its next step'}`}
                >
                  <UserItem
                    item={{
                      kind: 'user',
                      id: row.message.id,
                      text: row.message.text,
                      ts: row.message.ts,
                      ...(row.message.imageCount ? { imageCount: row.message.imageCount } : {}),
                    }}
                    nested
                  />
                </div>
                <div
                  class="text-muted-foreground mt-0.5 flex items-center justify-end gap-2 text-[0.6875rem]"
                >
                  <span class="opacity-50"
                    >{row.message.delivering ? `Sending to ${agentName}…` : 'Queued'}</span
                  >
                  {#if onWithdraw && !row.message.delivering}
                    {@const id = row.message.id}
                    <button
                      type="button"
                      class="hover:bg-muted hover:text-foreground flex items-center gap-0.5 rounded px-1"
                      title="Remove it before {teamQueue ? 'the team' : agentName} reads it"
                      onclick={() => onWithdraw(id)}
                    >
                      <XIcon class="size-3" aria-hidden="true" /> Remove
                    </button>
                  {/if}
                </div>
              </div>
            {:else if row.kind === 'unknownGroup'}
              <ItemBoundary item={row.items}><UnknownItem items={row.items} /></ItemBoundary>
            {:else if row.kind === 'shell' && shell}
              <ShellBlock {...shell} />
            {:else if row.kind === 'toolGroup'}
              <ItemBoundary item={row.items}
                ><ToolGroup name={row.name} items={row.items} /></ItemBoundary
              >
            {/if}
          </div>
        {/each}
      </div>
    </div>
  </div>
  {#if loadingOlder && !whole}
    <div
      class="bg-background/90 text-muted-foreground absolute top-2 left-1/2 -translate-x-1/2 rounded-full border px-2.5 py-0.5 text-xs"
      role="status"
    >
      Loading earlier messages…
    </div>
  {/if}
  {#if whole || (!stuck && total > height)}
    <div class="absolute right-4 bottom-3 flex items-center gap-2">
      {#if whole}
        <div
          class="bg-background text-muted-foreground flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs shadow-sm"
        >
          <span role="status">
            Loading the whole chat…{whole.done === null ? '' : ` ${Math.round(whole.done * 100)}%`}
          </span>
          <button
            type="button"
            class="text-foreground font-medium underline-offset-2 hover:underline"
            title="Keeps what is loaded so far"
            onclick={onStopWhole}
          >
            Stop
          </button>
        </div>
      {:else if hasMore && onLoadWhole && wholeOffered}
        <ActionTooltip label={wholeHint} side="top">
          {#snippet children({ props })}
            <button
              {...props}
              type="button"
              class="bg-background text-muted-foreground hover:text-foreground flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs shadow-sm"
              onclick={onLoadWhole}
            >
              <HistoryIcon class="size-4" aria-hidden="true" /> Load whole chat{historyBytes !==
                null && historyBytes >= BIG_HISTORY_BYTES
                ? ` (${historySize})`
                : ''}
            </button>
          {/snippet}
        </ActionTooltip>
      {/if}
      {#if !stuck && total > height}
        <button
          type="button"
          class="bg-background text-muted-foreground hover:text-foreground flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs shadow-sm"
          onclick={scrollToBottom}
        >
          <ArrowDownIcon class="size-4" aria-hidden="true" /> Jump to latest
        </button>
      {/if}
    </div>
  {/if}
</div>

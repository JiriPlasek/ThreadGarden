<script lang="ts">
  import type { ChatItem, ChatThread, TimelineBlock } from '@threadgarden/protocol';
  import { tick, untrack } from 'svelte';
  import { RequestError } from '#lib/service/client.js';
  import { fullTime } from '#lib/format/time.js';
  import { elapsed, tokens } from './format';
  import { gapDuration, layoutTimeline } from './timeline-layout';
  import ItemView from './items/ItemView.svelte';
  import ActivityStrip from './ActivityStrip.svelte';
  import { ACTIVITY_COLORS, activitySummary } from './timeline-activity';
  import { setChatActions } from './context';
  import type { TeamTimelineBlock } from '#lib/state/team-timeline.js';
  import { ThreadTimelines, type DisplayBlock } from '#lib/state/thread-timelines.svelte.js';
  import type { Api } from '#lib/state/api.js';
  import ProviderIcon from '../layout/ProviderIcon.svelte';
  import { agentNameOf } from '#lib/runtime.js';

  // Historical inspection must not offer live permission decisions or fork actions.
  setChatActions({});
  const activityDescriptionId = $props.id();

  let {
    sessionId,
    revision = 0,
    load,
    detail,
    onLeave,
    threads,
    threadApi,
    onOpenThread,
  }: {
    sessionId: string;
    /** The chat's seq (plus its team peer's): when it moves, the timeline is read again (debounced). */
    revision?: number;
    /** In a team chat, both agents' blocks, each tagged with its provider. */
    load: () => Promise<{ blocks: TeamTimelineBlock[]; pending?: true }>;
    detail: (blockId: string, offset: number) => Promise<{ items: ChatItem[]; hasMore: boolean }>;
    /** The Timeline of chat `sessionId` is no longer shown: the machine stops its reads. */
    onLeave?: (sessionId: string) => void;
    threads?: readonly ChatThread[] | undefined;
    threadApi?: Api;
    onOpenThread?: (sessionId: string) => void;
  } = $props();
  let ownBlocks = $state.raw<TeamTimelineBlock[]>([]);
  let children = $state.raw<ThreadTimelines>();
  const blocks = $derived<DisplayBlock[]>(
    children?.blocks.length ? [...ownBlocks, ...children.blocks] : ownBlocks,
  );
  let loading = $state(true);
  let error = $state<string | null>(null);
  let now = $state(Date.now());
  let scale = $state(2);
  let scrollArea = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewportWidth = $state(0);
  let viewportHeight = $state(0);
  let outerWidth = $state(0);
  let outerHeight = $state(0);
  const rightGutter = $derived(Math.max(0, outerWidth - viewportWidth));
  const bottomGutter = $derived(Math.max(0, outerHeight - viewportHeight));
  let selectedId = $state<string | null>(null);
  let details = $state.raw<ChatItem[]>([]);
  let detailLoading = $state(false);
  let detailError = $state<string | null>(null);
  let closeButton = $state<HTMLButtonElement | null>(null);
  let trigger: HTMLButtonElement | null = null;
  let hasMore = $state(false);
  /** The selected block as its details were read: they are read again only when it changes. */
  let detailFor = '';
  let generation = 0;
  let refreshGeneration = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last answer said agents were still being read. */
  let pending = false;
  /** When the selected block's details were last read. */
  let detailReadAt = 0;
  /** The block whose button has focus: kept in the DOM while it does. */
  let focusedId = $state<string | null>(null);
  const selected = $derived(blocks.find((b) => b.id === selectedId));
  const running = $derived(blocks.some((b) => b.status === 'running'));
  // `now` is part of the layout only while a block runs (its end is "now"): otherwise the
  // layout, its `yOf` and every strip stay as they are.
  const layout = $derived(layoutTimeline(blocks, running ? now : 0, scale));

  // Only what is near the viewport is in the DOM (a long chat has thousands of blocks).
  const OVERSCAN = 800;
  const windowTop = $derived(scrollTop - Math.max(OVERSCAN, viewportHeight));
  const windowBottom = $derived(
    scrollTop + (viewportHeight || OVERSCAN) + Math.max(OVERSCAN, viewportHeight),
  );
  const near = (y: number, height = 0): boolean => y + height >= windowTop && y <= windowBottom;
  // The selected and the focused block stay drawn when scrolled away, so focus is not lost.
  const drawn = (p: { block: DisplayBlock; y: number; height: number }): boolean =>
    p.block.id === selectedId || p.block.id === focusedId || near(p.y, p.height);
  const mainBlocks = $derived(layout.placed.filter((p) => p.lane === -1 && drawn(p)));
  /** One main column per agent of a team (Claude's, then Codex's), else one. */
  const columns = $derived(layout.columns.map((provider, index) => ({ provider, index })));
  /** Where the agent lanes start: after the time column and every main column. */
  const lanesLeft = $derived(80 + 240 * layout.columns.length);
  /**
   * A team's main columns stay put while scrolling sideways only with room for an
   * agent lane beside them (a phone has none): otherwise they scroll with the lanes.
   */
  const stickyMain = $derived(
    (layout.columns.length === 1 && !layout.threads.length) || viewportWidth >= lanesLeft + 180,
  );
  const laneBlocks = $derived(layout.placed.filter((p) => p.lane >= 0 && drawn(p)));
  const ticks = $derived(layout.ticks.filter((t) => near(t.y - 24, 24)));
  const waits = $derived(layout.waits.filter((w) => near(w.y, w.height)));
  const lanes = $derived(Array.from({ length: layout.lanes }, (_, i) => i));
  let scrollFrame = 0;
  const onScroll = (element: HTMLDivElement): void => {
    if (typeof requestAnimationFrame !== 'function') {
      scrollTop = element.scrollTop;
      return;
    }
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      scrollTop = element.scrollTop;
    });
  };

  const durationOf = (b: TimelineBlock): string =>
    b.startedAt === undefined
      ? 'Time unknown'
      : b.endedAt !== undefined
        ? elapsed(b.endedAt - b.startedAt)
        : b.status === 'running'
          ? elapsed(now - b.startedAt)
          : 'End time unknown';
  const clock = (at: number): string =>
    new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  /** " (Codex)" for a block of a team chat. */
  const whose = (b: TeamTimelineBlock): string =>
    b.provider ? ` (${agentNameOf(b.provider)})` : '';
  const label = (b: DisplayBlock): string =>
    `${b.thread ? 'Thread ' + b.thread.title : b.kind === 'turn' ? 'Turn' : 'Agent'}${whose(b)}: ${b.title} · ${b.status} · ${durationOf(b)}`;
  const description = (b: DisplayBlock): string =>
    [
      label(b),
      b.startedAt ? fullTime(b.startedAt) : '',
      b.activity ? activitySummary(b.activity) : '',
    ]
      .filter(Boolean)
      .join('\n');
  const tokenText = (b: TimelineBlock): string =>
    b.tokens === undefined ? '' : `${tokens(b.tokens)} tokens`;
  const tokenHint =
    'Reported input and output tokens processed, including cached input when available.';
  const tint = (b: TimelineBlock): string =>
    b.status === 'failed'
      ? 'border-red-500/25 bg-red-500/5'
      : b.status === 'running'
        ? 'border-blue-500/25 bg-blue-500/5'
        : b.status === 'completed'
          ? 'border-emerald-500/25 bg-emerald-500/5'
          : 'border-border bg-muted/40';

  const keys = new WeakMap<TeamTimelineBlock, string>();
  /** Everything a block shows, as a string: equal strings, same block. */
  const blockKey = (b: TeamTimelineBlock): string => {
    let key = keys.get(b);
    if (key === undefined) {
      const a = b.activity;
      key = [
        b.kind,
        b.provider,
        b.title,
        b.outcome,
        b.status,
        b.startedAt,
        b.promptAt,
        b.endedAt,
        b.toolCount,
        b.agentCount,
        b.tokens,
        b.model,
        a
          ? [
              a.startedAt,
              a.endedAt,
              a.binMs,
              a.bins,
              a.prompts,
              a.replies,
              a.reasoning,
              a.toolCalls,
              a.longestTool?.name,
              a.longestTool?.durationMs,
            ].join('/')
          : '',
      ].join('|');
      keys.set(b, key);
    }
    return key;
  };
  /** The new blocks, keeping each unchanged one (and the list, if none changed) as it was. */
  const merged = (next: TeamTimelineBlock[]): TeamTimelineBlock[] => {
    const old = new Map(ownBlocks.map((b) => [b.id, b]));
    let same = next.length === ownBlocks.length;
    const out = next.map((b, i) => {
      const previous = old.get(b.id);
      const kept = previous && blockKey(previous) === blockKey(b) ? previous : b;
      if (kept !== ownBlocks[i]) same = false;
      return kept;
    });
    return same ? ownBlocks : out;
  };
  const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  const refresh = async (id = sessionId): Promise<void> => {
    const token = ++refreshGeneration;
    clearTimeout(pendingTimer);
    // Asked again for agents still being read: a failed attempt asks again too.
    const comeBack = () => (pendingTimer = setTimeout(() => void refresh(id), 1500));
    try {
      const response = await load();
      if (id !== sessionId || token !== refreshGeneration) return;
      now = Date.now();
      ownBlocks = merged(
        response.blocks.filter(
          (b) => b.startedAt !== undefined && (b.endedAt !== undefined || b.status === 'running'),
        ),
      );
      error = null;
      // Some agents are still being read: come back for them while the Timeline is shown.
      pending = response.pending === true;
      if (pending) comeBack();
      if (selected && !selected.thread) checkDetails(selected);
    } catch (err) {
      if (id === sessionId && token === refreshGeneration && pending) comeBack();
      if (id === sessionId && token === refreshGeneration)
        error =
          err instanceof RequestError && err.code === 'METHOD_NOT_FOUND'
            ? 'Timeline needs a newer service on this machine. Update it or switch back to Chat.'
            : errorText(err);
    } finally {
      if (id === sessionId && token === refreshGeneration) loading = false;
    }
  };
  // The revision the last read covered: only a change after it reads again.
  let seenRevision = untrack(() => revision);
  $effect(() => {
    const id = sessionId;
    untrack(() => {
      ownBlocks = [];
      selectedId = null;
      details = [];
      loading = true;
      seenRevision = revision;
      void refresh(id);
    });
    return () => {
      generation++;
      refreshGeneration++;
      clearTimeout(pendingTimer);
      pending = false;
      onLeave?.(id);
    };
  });
  $effect(() => {
    const reader = threadApi ? new ThreadTimelines(threadApi, sessionId) : undefined;
    children = reader;
    return () => reader?.close();
  });
  $effect(() => children?.update(threads ?? []));
  $effect(() => {
    const block = selected;
    if (block?.thread) untrack(() => checkDetails(block));
  });
  $effect(() => {
    const r = revision;
    if (r === seenRevision) return;
    seenRevision = r;
    // Bursts of changes (a streaming reply) coalesce into one read.
    const timer = setTimeout(() => void refresh(), 350);
    return () => clearTimeout(timer);
  });
  // Ticks only while something runs: its block grows to "now" and its state is read again.
  $effect(() => {
    if (!running && !children?.live) return;
    const id = sessionId;
    const timer = setInterval(() => {
      now = Date.now();
      if (ownBlocks.some((b) => b.status === 'running')) void refresh(id);
      if (children?.live) children.refresh();
    }, 5000);
    return () => clearInterval(timer);
  });

  const readDetail = (block: DisplayBlock, offset: number) =>
    block.thread && threadApi
      ? threadApi.request('chat.timelineDetail', {
          sessionId: block.thread.sessionId,
          blockId: block.thread.blockId,
          offset,
        })
      : detail(block.id, offset);
  // Read again when it changed, and every 10 s while it runs: a background agent's
  // steps do not show in its block.
  const checkDetails = (block: DisplayBlock): void => {
    if (
      blockKey(block) !== detailFor ||
      (block.status === 'running' && Date.now() - detailReadAt >= 10_000)
    )
      void reloadDetails(block);
  };

  /** `items` merged into `list` by id: updated in place, new ones appended. */
  const upsert = (list: readonly ChatItem[], items: readonly ChatItem[]): ChatItem[] => {
    const at = new Map(list.map((item, i) => [item.id, i]));
    const out = [...list];
    for (const item of items) {
      const i = at.get(item.id);
      if (i === undefined) {
        at.set(item.id, out.length);
        out.push(item);
      } else out[i] = item;
    }
    return out;
  };
  /** The selected block's first page. */
  const inspect = async (id: string, focus = false): Promise<void> => {
    const token = ++generation;
    selectedId = id;
    const block = blocks.find((b) => b.id === id);
    if (!block) return;
    detailFor = blockKey(block);
    detailReadAt = Date.now();
    details = [];
    hasMore = false;
    detailError = null;
    detailLoading = true;
    if (focus) {
      await tick();
      closeButton?.focus();
    }
    try {
      const r = await readDetail(block, 0);
      if (token !== generation) return;
      details = upsert([], r.items);
      hasMore = r.hasMore;
    } catch (err) {
      if (token !== generation) return;
      detailError = errorText(err);
      detailFor = '';
    } finally {
      if (token === generation) detailLoading = false;
    }
  };
  /** The page after what is shown; nothing moves unless it arrives. */
  const loadMore = async (block: DisplayBlock): Promise<void> => {
    const token = ++generation;
    detailError = null;
    detailLoading = true;
    try {
      const r = await readDetail(block, details.length);
      if (token !== generation) return;
      details = upsert(details, r.items);
      hasMore = r.hasMore;
    } catch (err) {
      if (token === generation) detailError = errorText(err);
    } finally {
      if (token === generation) detailLoading = false;
    }
  };
  /** The selected block changed: read again as much as is shown. */
  const reloadDetails = async (block: DisplayBlock): Promise<void> => {
    const token = ++generation;
    detailFor = blockKey(block);
    detailReadAt = Date.now();
    const want = Math.max(1, details.length);
    try {
      let items: ChatItem[] = [];
      let more = false;
      do {
        const r = await readDetail(block, items.length);
        if (token !== generation) return;
        const before = items.length;
        items = upsert(items, r.items);
        more = r.hasMore;
        if (items.length === before) break;
      } while (more && items.length < want);
      details = items;
      hasMore = more;
      detailError = null;
    } catch (err) {
      if (token !== generation) return;
      detailError = errorText(err);
      detailFor = '';
    } finally {
      if (token === generation) detailLoading = false;
    }
  };
  const openBlock = (id: string, button: HTMLButtonElement): void => {
    trigger = button;
    void inspect(id, true);
  };
  const close = (): void => {
    const id = selectedId;
    selectedId = null;
    generation++;
    // Back to the block that opened it (kept drawn while selected); if it is gone
    // (a refresh dropped it), to the timeline itself.
    const button =
      trigger?.isConnected === true
        ? trigger
        : [...(scrollArea?.querySelectorAll<HTMLButtonElement>('[data-block-id]') ?? [])].find(
            (b) => b.dataset.blockId === id,
          );
    if (button) button.focus();
    else scrollArea?.focus();
  };
  const zoom = (factor: number): void => {
    scale = Math.max(0.25, Math.min(256, scale * factor));
  };
  const ACTIVITY_NAMES = ['Tool pending', 'Reasoning', 'User message', 'Assistant response'];
</script>

{#snippet gridLines()}
  {#each ticks as t (t.at)}
    <div
      aria-hidden="true"
      class="pointer-events-none absolute inset-x-0 border-t border-border/60"
      style:top="{t.y}px"
    ></div>
  {/each}
{/snippet}

{#snippet colorKey()}
  <div class="flex flex-col items-start gap-1">
    {#each ACTIVITY_NAMES as name, channel (name)}
      <span class="inline-flex items-center gap-1"
        ><span
          class="inline-block size-2 shrink-0 rounded-sm"
          style:background={ACTIVITY_COLORS[channel]}
        ></span>{name}</span
      >
    {/each}
  </div>
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  class="relative flex min-h-0 flex-1 flex-col"
  aria-label="Chat timeline"
  onkeydowncapture={(e) => {
    if (selectedId && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }}
>
  <div
    class="pointer-events-none absolute z-30 flex flex-col items-end gap-2"
    style:right="{12 + rightGutter}px"
    style:bottom="{12 + bottomGutter}px"
  >
    <div
      role="group"
      aria-label="Color meanings"
      class="pointer-events-auto rounded-md border bg-background/95 p-3 text-xs text-muted-foreground shadow-sm"
    >
      {@render colorKey()}
    </div>
    <div
      role="group"
      aria-label="Timeline navigation"
      title="Zoom: {scale} px/min. Short entries are expanded to keep their titles readable."
      class="pointer-events-auto inline-flex shrink-0 overflow-hidden rounded-md border bg-background/95 text-xs shadow-sm"
    >
      <button
        class="px-2.5 py-1.5 hover:bg-muted disabled:opacity-40"
        aria-label="Zoom out timeline"
        disabled={scale <= 0.25}
        onclick={() => zoom(0.5)}>−</button
      >
      <button
        class="border-l px-2.5 py-1.5 hover:bg-muted disabled:opacity-40"
        aria-label="Zoom in timeline"
        disabled={scale >= 256}
        onclick={() => zoom(2)}>+</button
      >
      <button
        class="border-l px-2.5 py-1.5 hover:bg-muted"
        aria-label="Refresh"
        title="Refresh timeline"
        onclick={() => {
          children?.refresh(true);
          void refresh();
        }}>↻</button
      >
      <button
        class="border-l px-2.5 py-1.5 hover:bg-muted"
        aria-label="Latest"
        title="Scroll to latest activity"
        onclick={() => scrollArea?.scrollTo({ top: scrollArea.scrollHeight, behavior: 'smooth' })}
        >↓</button
      >
    </div>
  </div>
  {#if error}<p role="alert" class="px-4 py-2 text-sm text-destructive">
      {error} <button class="underline" onclick={() => void refresh()}>Retry</button>
    </p>{/if}
  {#if children?.failed}
    <p role="alert" class="px-4 py-2 text-sm text-destructive">
      Some thread activity could not be loaded.
      <button class="underline" onclick={() => children?.refresh(true)}>Retry</button>
    </p>
  {/if}
  {#if loading || (children?.loading && !blocks.length)}<p
      role="status"
      class="p-6 text-sm text-muted-foreground"
    >
      Loading timeline…
    </p>
  {:else if blocks.length === 0 && !error}<p class="p-6 text-sm text-muted-foreground">
      No timeline entries to show.
    </p>
  {:else}
    <div
      bind:this={scrollArea}
      bind:clientWidth={viewportWidth}
      bind:clientHeight={viewportHeight}
      bind:offsetWidth={outerWidth}
      bind:offsetHeight={outerHeight}
      data-timeline-scroll
      tabindex="-1"
      class="min-h-0 flex-1 overflow-auto"
      onscroll={(e) => onScroll(e.currentTarget)}
      onwheel={(e) => {
        if (e.ctrlKey) {
          e.preventDefault();
          zoom(e.deltaY < 0 ? 2 : 0.5);
        }
      }}
    >
      <div
        class="sticky top-0 z-30 flex border-b bg-background text-xs font-medium"
        style:min-width="{lanesLeft + layout.lanes * 180}px"
      >
        <div class="sticky left-0 w-20 shrink-0 bg-background p-2">Time</div>
        {#each columns as c (c.index)}<div
            class="{stickyMain ? 'sticky' : 'relative'} w-60 shrink-0 border-x bg-background p-2"
            style:left={stickyMain ? `${80 + 240 * c.index}px` : undefined}
          >
            {c.provider ? agentNameOf(c.provider) : 'Main chat'}
          </div>{/each}
        {#each lanes as lane (lane)}
          {@const first = layout.threads[lane]}
          {#if first?.thread}
            {@const thread = first.thread}
            <button
              type="button"
              data-thread-lane={thread.sessionId}
              class="flex w-45 shrink-0 items-center gap-1.5 border-r p-2 hover:bg-muted"
              title="Open thread · {thread.title}{whose(first)}"
              aria-label="Open thread · {thread.title}{whose(first)}"
              onclick={() => onOpenThread?.(thread.sessionId)}
            >
              <ProviderIcon codex={first.provider === 'codex'} decorative />
              <span class="truncate">{thread.title}</span>
            </button>
          {:else}
            <div class="w-45 shrink-0 border-r p-2">
              Agent lane {lane - layout.threads.length + 1}
            </div>
          {/if}
        {/each}
      </div>
      <div
        class="relative flex"
        style:height="{layout.height}px"
        style:min-width="{lanesLeft + layout.lanes * 180}px"
      >
        <div
          class="sticky left-0 z-20 w-20 shrink-0 bg-background/95 text-[0.625rem] text-muted-foreground"
        >
          {#each ticks as t (t.at)}<time
              data-timeline-tick
              class="absolute right-0 left-2 -translate-y-full border-b border-border/60 pb-0.5 leading-3"
              style:top="{t.y}px"
              title={fullTime(t.at)}
              datetime={new Date(t.at).toISOString()}
            >
              {new Date(t.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}<br
              />{new Date(t.at).toLocaleTimeString(undefined, {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </time>{/each}
        </div>
        {#each columns as c (c.index)}<div
            class="{stickyMain
              ? 'sticky'
              : 'relative'} z-10 w-60 shrink-0 border-x bg-background/95"
            style:left={stickyMain ? `${80 + 240 * c.index}px` : undefined}
          >
            {@render gridLines()}
            {#each waits as wait (wait.start)}<div
                class="pointer-events-none absolute inset-x-2 overflow-hidden rounded border-l-2 border-dashed border-muted-foreground/40 px-2 text-[0.625rem] text-muted-foreground"
                style:top="{wait.y}px"
                style:height="{wait.height}px"
                style:background={'repeating-linear-gradient(135deg, transparent 0 5px, color-mix(in srgb, var(--muted-foreground) 10%, transparent) 5px 6px)'}
              >
                {#if wait.height >= 20}Waiting for next message · {elapsed(wait.duration)}{/if}
              </div>{/each}
            {#each mainBlocks.filter((p) => p.column === c.index) as p (p.block.id)}
              <button
                class="absolute inset-x-2 grid content-start overflow-hidden rounded border pr-2 pl-3 text-left text-xs hover:ring-2 focus-visible:ring-2 {tint(
                  p.block,
                )}"
                style:top="{p.y}px"
                style:height="{p.height}px"
                aria-label={label(p.block)}
                data-block-id={p.block.id}
                aria-pressed={selectedId === p.block.id}
                onfocus={() => (focusedId = p.block.id)}
                onblur={() => {
                  if (focusedId === p.block.id) focusedId = null;
                }}
                title={description(p.block)}
                aria-describedby={p.block.activity
                  ? `${activityDescriptionId}-${p.block.id}`
                  : undefined}
                onclick={(e) => openBlock(p.block.id, e.currentTarget)}
              >
                {#if p.block.activity}<span
                    class="sr-only"
                    id="{activityDescriptionId}-{p.block.id}"
                    >{activitySummary(p.block.activity)}</span
                  ><ActivityStrip
                    activity={p.block.activity}
                    top={p.y}
                    height={p.height}
                    yOf={layout.yOf}
                  />{/if}
                <time
                  data-timeline-block-time
                  class="text-[0.625rem] opacity-70"
                  datetime={new Date(
                    p.block.promptAt ?? p.block.startedAt ?? p.block.endedAt!,
                  ).toISOString()}
                  title={fullTime(p.block.promptAt ?? p.block.startedAt ?? p.block.endedAt!)}
                  >{clock(p.block.promptAt ?? p.block.startedAt ?? p.block.endedAt!)}</time
                >
                <div class="truncate font-medium">{p.block.title}</div>
                <div class="truncate opacity-70" title={tokenHint}>
                  {durationOf(p.block)}{p.block.tokens !== undefined
                    ? ` · ${tokenText(p.block)}`
                    : ''}
                </div>
                {#if p.height >= 96}<div class="line-clamp-2 opacity-80">
                    {p.block.outcome}
                  </div>{/if}
              </button>
            {/each}
          </div>{/each}
        <div class="relative flex-1">
          <div class="pointer-events-none absolute inset-0 flex" aria-hidden="true">
            {#each lanes as lane (lane)}
              <div class="h-full w-45 shrink-0 border-r"></div>
            {/each}
          </div>
          {@render gridLines()}
          {#each laneBlocks as p (p.block.id)}
            <button
              class="absolute grid w-41 content-start overflow-hidden rounded border pr-2 pl-3 text-left text-xs hover:ring-2 focus-visible:ring-2 {tint(
                p.block,
              )}"
              style:left="{p.lane * 180 + 8}px"
              data-thread-turn={p.block.thread?.sessionId}
              style:top="{p.y}px"
              style:height="{p.height}px"
              aria-label={label(p.block)}
              data-block-id={p.block.id}
              aria-pressed={selectedId === p.block.id}
              onfocus={() => (focusedId = p.block.id)}
              onblur={() => {
                if (focusedId === p.block.id) focusedId = null;
              }}
              title={description(p.block)}
              aria-describedby={p.block.activity
                ? `${activityDescriptionId}-${p.block.id}`
                : undefined}
              onclick={(e) => openBlock(p.block.id, e.currentTarget)}
            >
              {#if p.block.activity}<span class="sr-only" id="{activityDescriptionId}-{p.block.id}"
                  >{activitySummary(p.block.activity)}</span
                ><ActivityStrip
                  activity={p.block.activity}
                  top={p.y}
                  height={p.height}
                  yOf={layout.yOf}
                />{/if}
              {#if p.block.thread}
                <div class="truncate text-[0.625rem] opacity-70">
                  {clock(p.block.startedAt!)} · {p.block.status}
                </div>
              {/if}
              <div class="truncate font-medium">{p.block.title}</div>
              <div class="truncate opacity-70">
                <span title={tokenHint}>{tokenText(p.block)}</span>{p.block.tokens !== undefined
                  ? ' · '
                  : ''}{durationOf(p.block)}
              </div>
              {#if p.block.activity && p.block.activity.prompts > 1}<div
                  class="truncate text-[0.625rem] opacity-80"
                >
                  ↔ {p.block.activity.prompts} prompts
                </div>{/if}
              {#if p.height >= 66}<div class="truncate opacity-70">
                  {[p.block.provider && agentNameOf(p.block.provider), p.block.model]
                    .filter(Boolean)
                    .join(' · ')}
                </div>{/if}
            </button>
          {/each}
        </div>
        {#each layout.gaps as gap (gap.start)}<div
            class="pointer-events-none absolute inset-x-20 z-20 border-y border-dashed bg-muted/95 px-3 py-1 text-[0.6875rem] text-muted-foreground"
            style:top="{gap.y}px"
          >
            ⋯ {gapDuration(gap.end - gap.start, elapsed)} with no recorded activity ⋯
          </div>{/each}
        {#if layout.nowY !== undefined}<div
            class="pointer-events-none absolute inset-x-0 z-20 border-t border-blue-500"
            style:top="{layout.nowY}px"
          >
            <span class="bg-background px-2 text-[0.625rem] text-blue-500">Now</span>
          </div>{/if}
      </div>
    </div>
  {/if}
  {#if selected}
    <aside
      aria-label="Timeline details"
      class="absolute inset-y-0 right-0 z-40 flex w-full max-w-lg flex-col border-l bg-background shadow-xl"
    >
      <div class="flex items-start gap-3 border-b p-4">
        <div class="min-w-0 flex-1">
          {#if selected.thread}
            {@const thread = selected.thread}
            <div class="mb-1 flex items-center gap-2 text-xs">
              <span class="truncate font-medium" title={thread.title}>{thread.title}</span>
              <button
                type="button"
                class="shrink-0 underline"
                onclick={() => onOpenThread?.(thread.sessionId)}>Open thread</button
              >
            </div>
          {/if}
          <h3 class="text-sm font-medium">{selected.title}</h3>
          {#if selected.provider}<p class="mt-1 text-xs text-muted-foreground">
              {agentNameOf(selected.provider)}
            </p>{/if}
          <p class="mt-1 text-xs text-muted-foreground">
            {durationOf(selected)}{selected.tokens !== undefined ? ` · ${tokenText(selected)}` : ''}
          </p>
          {#if selected.startedAt}<p class="mt-1 text-xs text-muted-foreground">
              {fullTime(selected.startedAt)}{selected.endedAt
                ? ` → ${fullTime(selected.endedAt)}`
                : ''}
            </p>{/if}
        </div>
        <button
          bind:this={closeButton}
          class="rounded border px-2 py-1 text-xs"
          aria-label="Close timeline details"
          onclick={close}>Close</button
        >
      </div>
      {#if selected.activity}
        <div class="border-b px-4 py-2 text-xs" aria-label="Recorded activity">
          <div class="mb-1">{@render colorKey()}</div>
          <p class="text-muted-foreground">{activitySummary(selected.activity)}</p>
        </div>
      {/if}
      <div class="min-h-0 flex-1 overflow-y-auto p-4">
        {#each details as item (item.id)}<div class="mb-4"><ItemView {item} /></div>{/each}
        {#if detailError}<p role="alert" class="text-sm text-destructive">{detailError}</p>
          <button
            class="text-xs underline"
            onclick={() => void (details.length ? loadMore(selected!) : inspect(selected!.id))}
            >Retry</button
          >{/if}
        {#if detailLoading}<p role="status" class="text-xs text-muted-foreground">
            Loading messages…
          </p>
        {:else if !details.length && !detailError}<p class="text-sm text-muted-foreground">
            No saved messages are available for this agent yet.
          </p>{/if}
        {#if hasMore && !detailLoading}<button
            class="rounded border px-3 py-2 text-xs"
            onclick={() => void loadMore(selected!)}>Load more messages</button
          >{/if}
      </div>
    </aside>
  {/if}
</section>

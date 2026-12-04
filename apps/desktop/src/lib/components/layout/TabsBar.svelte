<script lang="ts">
  import { tick } from 'svelte';
  import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
  import Columns2Icon from '@lucide/svelte/icons/columns-2';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import SearchIcon from '@lucide/svelte/icons/search';
  import SquareIcon from '@lucide/svelte/icons/square';
  import XIcon from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import { useApp } from '#lib/state/context.js';
  import { machineAway } from '#lib/state/machines.svelte.js';
  import { parseChatKey } from '#lib/state/refs.js';
  import { SPLIT_MAX } from '#lib/state/tabs.svelte.js';
  import { CHAT_TAB } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';
  import { formatCombos, shortcut } from '#lib/shortcuts.js';
  import { ANALYTICS_TAB_ID, panelId, rawStatus, shownStatus, tabId } from './chat-info';
  import IconButton from './IconButton.svelte';
  import RunningBadge from './RunningBadge.svelte';
  import ScheduledBadge from './ScheduledBadge.svelte';
  import StatusIcon from './StatusIcon.svelte';

  /**
   * One tab per open chat (spec §6.1). Middle-click, the × button or Ctrl/Cmd+W
   * close a tab (every key is listed in `shortcuts.ts`); closing only drops the view, the session keeps running.
   * A right-click on a tab offers Close, Close others, Close to the right and Close all.
   * "+" (Ctrl/Cmd+N) starts a new chat, in the selected project if there is one.
   * Tabs are keyed by chat key (`machineId/sessionId`); each is described by its machine's scope.
   * The strip scrolls sideways by dragging its empty space or the mouse wheel (`dragScroll`).
   * A drag on a chat tab moves it (the order is saved on drop); so does Ctrl+Shift+Left/Right
   * on a focused tab. The Analytics tab stays first. A tab clips its own content, the title
   * giving way first.
   *
   * Side by side (files-in-chat spec): Ctrl/Cmd+click picks chat tabs (Esc drops them);
   * with two or three picked, "Side by side" shows them next to each other. A tab's
   * right-click menu offers it too, with the chats on screen. Tabs side by side read
   * as shown, the focused one as the selected tab; "Unsplit" goes back to one.
   */
  const { tabs, places, interaction, usage, scopes, machines, workspaces } = useApp();

  /** In the selected project, on its machine (This PC's when it names none). */
  const newChat = (): void => {
    const sel = places.selected;
    const scope =
      sel.kind === 'project' ? scopes.get(sel.machineId ?? scopes.local().machineId) : undefined;
    const project =
      sel.kind === 'project'
        ? scope?.places.projects.find((p) => p.projectId === sel.projectId)
        : null;
    interaction.openNewChat(project?.path ?? null, scope?.machineId ?? null);
  };

  /** Each machine's listed chats by session id. */
  const listed = $derived(
    new Map(
      scopes
        .all()
        .map((s) => [s.machineId, new Map(s.sessions.items.map((c) => [c.sessionId, c]))]),
    ),
  );

  const info = (key: string) => {
    const ref = parseChatKey(key);
    const scope = ref ? scopes.get(ref.machineId) : undefined;
    const sessionId = ref?.sessionId ?? key;
    const chat = scope?.chats.get(sessionId);
    const listedSummary = ref ? listed.get(ref.machineId)?.get(sessionId) : undefined;
    // A background tab that was never shown has only a summary (see chats.sync).
    const peek = chat ? undefined : scope?.chats.summaryOf(sessionId);
    const summary = listedSummary ?? chat?.summary ?? peek ?? null;
    // Not connected to the machine (the chat view's read-only signal): nothing runs there (R10).
    const away = ref ? machineAway(machines, ref.machineId) : false;
    return {
      sessionId,
      title: summary?.title ?? 'Loading…',
      status: shownStatus(
        chat?.loaded ? chat.status : (peek?.status ?? listedSummary?.status ?? 'history'),
        away,
      ),
      raw: rawStatus(summary),
      // Tasks are known for loaded chats only; closed or unseen tabs are never asked.
      running: away ? 0 : (chat?.running ?? 0),
      scheduled: scope?.scheduled.forChat(sessionId) ?? [],
    };
  };

  let tablist = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const active = tabs.active;
    if (!active || !tablist) return;
    tablist
      .querySelector<HTMLElement>(`[data-chat-key="${CSS.escape(active)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  const focusTab = (key: string): void => {
    tabs.activate(key);
    tablist?.querySelector<HTMLElement>(`[data-chat-key="${CSS.escape(key)}"]`)?.focus();
  };

  /** Ctrl+Shift+Left/Right: the focused tab moves one place and keeps the focus. */
  const moveFocused = (e: KeyboardEvent, by: -1 | 1): void => {
    const key = e.target instanceof HTMLElement ? e.target.dataset.chatKey : undefined;
    e.preventDefault();
    if (key === undefined) return;
    const i = tabs.open.indexOf(key);
    if (i < 0 || i + by < 0 || i + by >= tabs.open.length) return;
    tabs.move(key, i + by);
    // The keyed list moved the tab's element, which may have dropped the focus.
    void tick().then(() =>
      tablist?.querySelector<HTMLElement>(`[data-chat-key="${CSS.escape(key)}"]`)?.focus(),
    );
  };

  const onTabsKey = (e: KeyboardEvent): void => {
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      if (e.key === 'ArrowLeft') return moveFocused(e, -1);
      if (e.key === 'ArrowRight') return moveFocused(e, 1);
    }
    const i = tabs.active ? tabs.open.indexOf(tabs.active) : -1;
    const n = tabs.open.length;
    if (n === 0) return;
    let next: number;
    if (e.key === 'ArrowRight') next = (i + 1) % n;
    else if (e.key === 'ArrowLeft') next = (i - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Delete' && tabs.active) {
      e.preventDefault();
      tabs.close(tabs.active);
      return;
    } else return;
    e.preventDefault();
    focusTab(tabs.open[next]!);
  };

  /** The active chat shows one of its file or diff tabs. */
  const filesTabShown = (): boolean => {
    const w = tabs.active && !tabs.analyticsShown ? workspaces.find(tabs.active) : undefined;
    return !!w && w.active !== CHAT_TAB;
  };

  const onWindowKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && tabs.selection.length > 0 && !e.defaultPrevented) {
      // A dialog or menu closes first.
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      tabs.clearSelection();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey || e.defaultPrevented) return;
    // A modal dialog (rename, confirmation) owns the keyboard while it is open.
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    if (e.key.toLowerCase() === 'n' && !e.shiftKey) {
      e.preventDefault();
      newChat();
    } else if (e.key.toLowerCase() === 'w' && !e.shiftKey && tabs.analyticsShown) {
      e.preventDefault();
      tabs.closeAnalytics();
    } else if (e.key.toLowerCase() === 'w' && !e.shiftKey && tabs.active) {
      e.preventDefault();
      // A file or diff tab of the chat is shown: that tab closes (files in a chat).
      const w = workspaces.find(tabs.active);
      if (w && w.active !== CHAT_TAB) void w.close(w.active);
      else tabs.close(tabs.active);
    } else if (e.key === 'Tab' && e.ctrlKey && filesTabShown()) {
      e.preventDefault();
      const w = workspaces.find(tabs.active!)!;
      const ids = w.tabs.map((t) => t.id);
      const n = ids.length;
      w.activate(ids[(ids.indexOf(w.active) + (e.shiftKey ? -1 : 1) + n) % n]!);
    } else if (e.key === 'Tab' && e.ctrlKey && tabs.open.length > 1) {
      e.preventDefault();
      const n = tabs.open.length;
      const i = tabs.active ? tabs.open.indexOf(tabs.active) : -1;
      tabs.activate(tabs.open[(i + (e.shiftKey ? -1 : 1) + n) % n]!);
    }
  };

  /** A click shows the chat; with Ctrl/Cmd it picks the tab for side by side instead. */
  const onTabClick = (e: MouseEvent, key: string): void => {
    if (e.ctrlKey || e.metaKey) tabs.toggleSelect(key);
    else tabs.activate(key);
  };

  const sideBySideTitle = $derived(
    tabs.canSideBySide
      ? `Show the ${tabs.selection.length} picked chats side by side`
      : `Up to ${SPLIT_MAX} chats side by side`,
  );

  const onAux = (e: MouseEvent, key: string): void => {
    if (e.button !== 1) return;
    e.preventDefault();
    tabs.close(key);
  };
</script>

<svelte:window onkeydown={onWindowKey} />

{#snippet tabMenu(m: {
  close: () => void;
  closeOthers: () => void;
  closeToRight: () => void;
  /** Some other tab is open. */
  others: boolean;
  /** Some tab is to the right of this one. */
  right: boolean;
  active: boolean;
  /** Shows this chat side by side with others (when it can). */
  sideBySide?: () => void;
  /** This chat is side by side: back to one. */
  unsplit?: () => void;
})}
  <ContextMenu.Content class="min-w-40">
    <ContextMenu.Item class="py-1 text-xs" onSelect={m.close}>
      Close
      {#if m.active}<ShortcutHint combos={shortcut('tab-close').combos} />{/if}
    </ContextMenu.Item>
    <ContextMenu.Item class="py-1 text-xs" disabled={!m.others} onSelect={m.closeOthers}>
      Close others
    </ContextMenu.Item>
    <ContextMenu.Item class="py-1 text-xs" disabled={!m.right} onSelect={m.closeToRight}>
      Close to the right
    </ContextMenu.Item>
    <ContextMenu.Separator />
    {#if m.sideBySide}
      <ContextMenu.Item class="py-1 text-xs" onSelect={m.sideBySide}>Side by side</ContextMenu.Item>
      <ContextMenu.Separator />
    {:else if m.unsplit}
      <ContextMenu.Item class="py-1 text-xs" onSelect={m.unsplit}>Unsplit</ContextMenu.Item>
      <ContextMenu.Separator />
    {/if}
    <ContextMenu.Item class="py-1 text-xs" onSelect={tabs.closeAll}>Close all</ContextMenu.Item>
  </ContextMenu.Content>
{/snippet}

<div class="bar flex h-9 shrink-0 border-b">
  <div
    bind:this={tablist}
    role="tablist"
    aria-label="Open chats"
    tabindex="-1"
    class="scroll-fade flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]"
    use:dragScroll={{ onMove: tabs.moveBefore, onDrop: tabs.saveOrder }}
    onkeydown={onTabsKey}
  >
    {#if tabs.analyticsOpen}
      <!-- v1.3: the Analytics view's own tab, first; it is not a chat. -->
      <ContextMenu.Root>
        <ContextMenu.Trigger>
          {#snippet child({ props })}
            <div
              {...props}
              role="presentation"
              class={cn(
                'group relative flex max-w-56 min-w-28 shrink-0 items-center overflow-hidden border-r',
                tabs.analyticsShown
                  ? 'bg-background text-foreground after:bg-primary after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                  : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
              )}
            >
              <button
                type="button"
                role="tab"
                id={ANALYTICS_TAB_ID}
                aria-selected={tabs.analyticsShown}
                aria-controls="chat-panel"
                tabindex={tabs.analyticsShown ? 0 : -1}
                class="focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pr-1 pl-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onclick={tabs.showAnalytics}
                onmousedown={(e) => e.button === 1 && e.preventDefault()}
                onauxclick={(e) => e.button === 1 && tabs.closeAnalytics()}
              >
                <ChartColumnIcon class="size-3.5 shrink-0" aria-hidden="true" />
                <span class="truncate">Analytics</span>
              </button>
              <IconButton
                label="Close Analytics"
                shortcut={tabs.analyticsShown ? shortcut('tab-close').combos[0] : undefined}
                tabindex={-1}
                class={cn(
                  'mr-1 size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                  tabs.analyticsShown && 'opacity-60',
                )}
                onclick={tabs.closeAnalytics}
              >
                <XIcon class="size-3.5" aria-hidden="true" />
              </IconButton>
            </div>
          {/snippet}
        </ContextMenu.Trigger>
        {@render tabMenu({
          close: tabs.closeAnalytics,
          closeOthers: tabs.closeChats,
          closeToRight: tabs.closeChats,
          others: tabs.open.length > 0,
          right: tabs.open.length > 0,
          active: tabs.analyticsShown,
        })}
      </ContextMenu.Root>
    {/if}
    {#each tabs.open as key, i (key)}
      {@const t = info(key)}
      {@const active = key === tabs.active}
      <!-- Side by side but not focused: on screen, its top line quieter than the focused one's. -->
      {@const onScreen = tabs.split !== null && tabs.isShown(key)}
      {@const shown = onScreen && !active}
      {@const picked = tabs.selection.includes(key)}
      {@const together = tabs.sideBySideWith(key)}
      {@const inSplit = tabs.split?.keys.includes(key) === true}
      <ContextMenu.Root>
        <ContextMenu.Trigger>
          {#snippet child({ props })}
            <div
              {...props}
              role="presentation"
              data-reorder-key={key}
              class={cn(
                'group relative flex max-w-56 min-w-28 shrink-0 items-center overflow-hidden border-r',
                active
                  ? 'bg-background text-foreground after:bg-primary after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                  : shown
                    ? 'bg-background text-foreground after:bg-primary/35 after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                    : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
                picked && 'bg-primary/10 ring-primary/40 ring-1 ring-inset',
              )}
            >
              <button
                type="button"
                role="tab"
                id={tabId(key)}
                data-tab={t.sessionId}
                data-chat-key={key}
                data-shown={onScreen || undefined}
                data-picked={picked || undefined}
                aria-selected={active}
                aria-controls={panelId(key, tabs.analyticsShown ? null : tabs.split)}
                tabindex={active ? 0 : -1}
                title="{t.title} · {formatCombos(shortcut('tab-close-click').combos).join(
                  ' or ',
                )} to close{active
                  ? ` · ${formatCombos(shortcut('chat-rename').combos).join(' or ')} to rename`
                  : ''}"
                class="focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pr-1 pl-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onclick={(e) => onTabClick(e, key)}
                onmousedown={(e) => e.button === 1 && e.preventDefault()}
                onauxclick={(e) => onAux(e, key)}
              >
                <StatusIcon status={t.status} raw={t.raw} />
                <span class="min-w-0 truncate">{t.title}</span>
                {#if t.running > 0}
                  <RunningBadge count={t.running} compact />
                {/if}
                {#if t.scheduled.length > 0}
                  <ScheduledBadge sends={t.scheduled} now={usage.now} />
                {/if}
              </button>
              <IconButton
                label="Close {t.title}"
                shortcut={active ? shortcut('tab-close').combos[0] : undefined}
                tabindex={-1}
                class={cn(
                  'mr-1 size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                  active && 'opacity-60',
                )}
                onclick={() => tabs.close(key)}
                onauxclick={(e) => onAux(e, key)}
              >
                <XIcon class="size-3.5" aria-hidden="true" />
              </IconButton>
            </div>
          {/snippet}
        </ContextMenu.Trigger>
        {@render tabMenu({
          close: () => tabs.close(key),
          closeOthers: () => tabs.closeOthers(key),
          closeToRight: () => tabs.closeToRight(key),
          others: tabs.open.length > 1 || tabs.analyticsOpen,
          right: i < tabs.open.length - 1,
          active,
          sideBySide:
            (picked || !inSplit) && together.length >= 2 && together.length <= SPLIT_MAX
              ? () => tabs.sideBySide(together)
              : undefined,
          unsplit: inSplit ? tabs.unsplit : undefined,
        })}
      </ContextMenu.Root>
    {/each}
  </div>
  <div class="flex shrink-0 items-center justify-center gap-0.5 px-1">
    {#if tabs.selection.length >= 2}
      <Button
        variant="ghost"
        size="xs"
        class="text-muted-foreground hover:text-foreground"
        title={sideBySideTitle}
        disabled={!tabs.canSideBySide}
        onclick={() => tabs.sideBySide()}
      >
        <Columns2Icon aria-hidden="true" />Side by side
      </Button>
    {:else if tabs.split && !tabs.analyticsShown}
      <Button
        variant="ghost"
        size="xs"
        class="text-muted-foreground hover:text-foreground"
        title="Show only the focused chat"
        onclick={tabs.unsplit}
      >
        <SquareIcon aria-hidden="true" />Unsplit
      </Button>
    {/if}
    <IconButton
      label="Quick switcher"
      shortcut={shortcut('quick-switcher').combos[0]}
      onclick={() => (interaction.switcherOpen = true)}><SearchIcon /></IconButton
    >
    <IconButton label="New chat" shortcut={shortcut('new-chat').combos[0]} onclick={newChat}>
      <PlusIcon />
    </IconButton>
  </div>
</div>

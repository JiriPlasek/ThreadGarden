<script lang="ts">
  import { tick } from 'svelte';
  import MessageCircleIcon from '@lucide/svelte/icons/message-circle';
  import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import SearchIcon from '@lucide/svelte/icons/search';
  import XIcon from '@lucide/svelte/icons/x';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import type { TabDrag } from '#lib/layout/tab-drag.svelte.js';
  import { useApp } from '#lib/state/context.js';
  import type { Edge } from '#lib/state/layout.svelte.js';
  import { machineAway } from '#lib/state/machines.svelte.js';
  import { chatKey, parseChatKey } from '#lib/state/refs.js';
  import { TAB_COLORS } from '#lib/state/tab-colors.svelte.js';
  import { ANALYTICS_TAB, isUtilityTab } from '#lib/state/tabs.svelte.js';
  import { cn } from '#lib/utils.js';
  import { formatCombos, shortcut } from '#lib/shortcuts.js';
  import { ANALYTICS_TAB_ID, rawStatus, shownStatus, tabId } from './chat-info';
  import IconButton from './IconButton.svelte';
  import RunningBadge from './RunningBadge.svelte';
  import ScheduledBadge from './ScheduledBadge.svelte';
  import StatusIcon from './StatusIcon.svelte';
  import TabColorRow from './TabColorRow.svelte';
  import TabKeys, { startNewChat } from './TabKeys.svelte';

  /**
   * One editor group's chat tabs (spec §6.1; editor groups spec §1): one tab
   * per chat in the group, and the Analytics tab when it is here.
   * Middle-click, the × button or Ctrl/Cmd+W close a tab (every key is listed
   * in `shortcuts.ts`); closing only drops the view, the session keeps
   * running. A right-click on a chat's tab offers its colour (a soft tint of the
   * tab, stronger on the active one; `TabColors`), and on any tab Close, Close others, Close to the
   * right, Split right, Split down, Move to group and Close all (in this
   * group). "+" starts a new chat in this group (the focused one: Ctrl/Cmd+N),
   * in the selected project if there is one.
   *
   * Tabs are keyed by chat key (`machineId/sessionId`); each is described by its
   * machine's scope. The strip scrolls sideways by dragging its empty space or
   * the mouse wheel (`dragScroll`). A drag on a tab moves it (`TabDrag`):
   * between tabs of a row, into a group, or onto a group's edge for a new
   * group; Ctrl+Shift+Left/Right moves a focused tab in its row. A tab clips
   * its own content, the title giving way first. The focused group's active
   * tab reads as selected; another group's active tab as shown, quieter.
   */
  let {
    groupId: givenGroup,
    drag,
    newChat = () => startNewChat(app),
    switcher = true,
    panelId: givenPanel,
    keys = true,
  }: {
    /** The group shown (default: the focused one). */
    groupId?: string;
    drag?: TabDrag;
    /** Starts a new chat (in the focused group: this one is focused first). */
    newChat?: () => void;
    /** This row holds the quick switcher's button (the top right group's). */
    switcher?: boolean;
    /** The id of the panel this group shows (`aria-controls`). */
    panelId?: string;
    /** The window's tab keys are heard here (`TabKeys`; off when the rows are many). */
    keys?: boolean;
  } = $props();

  const app = useApp();
  const { tabs, interaction, usage, scopes, machines } = app;

  const groupId = $derived(givenGroup ?? tabs.layout.focused);
  const panelId = $derived(
    givenPanel ?? (tabs.layout.groups.length === 1 ? 'chat-panel' : `chat-panel-${groupId}`),
  );
  const group = $derived(tabs.layout.group(groupId));
  const ids = $derived(group?.tabs.map((t) => t.id) ?? []);
  const focused = $derived(tabs.layout.focused === groupId);
  const groups = $derived(tabs.layout.groups);
  const number = $derived(groups.findIndex((g) => g.id === groupId) + 1);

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
    // Switching normally retargets the same tab. A restored layout can still
    // have both IDs open before the inactive tab has been shown.
    const separate =
      ref && chat?.peer && tabs.layout.has(chatKey({ ...ref, sessionId: chat.peer.sessionId }));
    return {
      sessionId,
      title: summary?.title ?? 'Loading…',
      status: shownStatus(
        chat?.loaded ? chat.status : (peek?.status ?? listedSummary?.status ?? 'history'),
        away,
      ),
      raw: rawStatus(summary),
      // Tasks are known for loaded chats only; closed or unseen tabs are never asked.
      running: away || !chat ? 0 : separate ? chat.ownRunning : chat.running,
      scheduled: scope?.scheduled.forChat(sessionId) ?? [],
    };
  };

  let tabWidth = $state(0);
  let tablist = $state<HTMLDivElement | null>(null);
  const tabEl = (key: string): HTMLElement | null =>
    tablist?.querySelector<HTMLElement>(`[role="tab"][data-tab-key="${CSS.escape(key)}"]`) ?? null;

  $effect(() => {
    void tabWidth;
    const active = group?.active;
    if (!active || !tablist) return;
    tabEl(active)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  const focusTab = (key: string): void => {
    tabs.activate(key);
    void tick().then(() => tabEl(key)?.focus());
  };

  /** Ctrl+Shift+Left/Right: the focused tab moves one place in its row and keeps the focus. */
  const moveFocused = (e: KeyboardEvent, by: -1 | 1): void => {
    const key = e.target instanceof HTMLElement ? e.target.dataset.tabKey : undefined;
    e.preventDefault();
    if (key === undefined) return;
    const i = ids.indexOf(key);
    if (i < 0 || i + by < 0 || i + by >= ids.length) return;
    tabs.move(key, i + by);
    // The keyed list moved the tab's element, which may have dropped the focus.
    void tick().then(() => tabEl(key)?.focus());
  };

  const onTabsKey = (e: KeyboardEvent): void => {
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      if (e.key === 'ArrowLeft') return moveFocused(e, -1);
      if (e.key === 'ArrowRight') return moveFocused(e, 1);
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const active = group?.active ?? '';
    const i = ids.indexOf(active);
    const n = ids.length;
    if (n === 0) return;
    let next: number;
    if (e.key === 'ArrowRight') next = (i + 1) % n;
    else if (e.key === 'ArrowLeft') next = (i - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Delete' && active) {
      e.preventDefault();
      tabs.close(active);
      return;
    } else return;
    e.preventDefault();
    focusTab(ids[next]!);
  };

  const onAux = (e: MouseEvent, key: string): void => {
    if (e.button !== 1) return;
    e.preventDefault();
    tabs.close(key);
  };

  const addChat = (): void => {
    tabs.layout.focus(groupId);
    newChat();
  };

  const split = (key: string, edge: Edge): void => tabs.splitTab(key, edge);
</script>

{#snippet tabMenu(key: string, i: number, active: boolean)}
  {@const alone = ids.length === 1}
  {@const canSplit = tabs.canSplit(key, groupId, 'right')}
  {@const others = groups.filter((g) => g.id !== groupId)}
  <ContextMenu.Content class="min-w-44">
    {#if !isUtilityTab(key)}
      <TabColorRow color={tabs.colors.of(key)} onPick={(c) => tabs.colors.set(key, c)} />
      <ContextMenu.Separator />
    {/if}
    <ContextMenu.Item class="py-1 text-xs" onSelect={() => tabs.close(key)}>
      Close
      {#if active && focused}<ShortcutHint combos={shortcut('tab-close').combos} />{/if}
    </ContextMenu.Item>
    <ContextMenu.Item class="py-1 text-xs" disabled={alone} onSelect={() => tabs.closeOthers(key)}>
      Close others
    </ContextMenu.Item>
    <ContextMenu.Item
      class="py-1 text-xs"
      disabled={i >= ids.length - 1}
      onSelect={() => tabs.closeToRight(key)}
    >
      Close to the right
    </ContextMenu.Item>
    <ContextMenu.Separator />
    <ContextMenu.Item
      class="py-1 text-xs"
      disabled={!canSplit}
      onSelect={() => split(key, 'right')}
    >
      Split right
    </ContextMenu.Item>
    <ContextMenu.Item
      class="py-1 text-xs"
      disabled={!canSplit}
      onSelect={() => split(key, 'bottom')}
    >
      Split down
    </ContextMenu.Item>
    {#if others.length > 0}
      <ContextMenu.Sub>
        <ContextMenu.SubTrigger class="py-1 text-xs">Move to group</ContextMenu.SubTrigger>
        <ContextMenu.SubContent class="min-w-32">
          {#each others as g (g.id)}
            {@const n = groups.indexOf(g) + 1}
            <ContextMenu.Item class="py-1 text-xs" onSelect={() => tabs.moveToGroup(key, g.id)}>
              Group {n}
            </ContextMenu.Item>
          {/each}
        </ContextMenu.SubContent>
      </ContextMenu.Sub>
    {/if}
    <ContextMenu.Separator />
    <ContextMenu.Item class="py-1 text-xs" onSelect={() => tabs.closeAll(key)}>
      Close all
    </ContextMenu.Item>
  </ContextMenu.Content>
{/snippet}

{#if keys}<TabKeys />{/if}

<div class="bar flex h-9 shrink-0 border-b" data-group-tabs={groupId}>
  <div
    bind:this={tablist}
    bind:clientWidth={tabWidth}
    role="tablist"
    aria-label={groups.length > 1 ? `Open chats, group ${number}` : 'Open chats'}
    tabindex="-1"
    class="scroll-fade flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]"
    use:dragScroll={{ skip: '[data-drag-tab]' }}
    onkeydown={onTabsKey}
  >
    {#each ids as key, i (key)}
      {@const active = key === group?.active}
      {@const selected = active && focused}
      <!-- The active tab of a group without the focus: on screen, its top line quieter. -->
      {@const shown = active && !focused && tabs.layout.fits}
      {@const dragged = drag?.source?.id === key}
      {@const analytics = key === ANALYTICS_TAB}
      {@const t = isUtilityTab(key) ? null : info(key)}
      {@const title = t ? t.title : analytics ? 'Analytics' : 'ChatGPT'}
      {@const color = t ? tabs.colors.of(key) : null}
      <ContextMenu.Root>
        <ContextMenu.Trigger>
          {#snippet child({ props })}
            <div
              {...props}
              role="presentation"
              data-drag-tab={key}
              data-tab-color={color ?? undefined}
              style:--tab-color={color ? TAB_COLORS[color] : undefined}
              class={cn(
                'group relative flex max-w-56 min-w-28 shrink-0 items-center overflow-hidden border-r',
                selected
                  ? 'bg-background text-foreground after:bg-link after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                  : shown
                    ? 'bg-background text-foreground after:bg-primary/35 after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                    : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
                // Tints and text that keep the title at 4.5:1 in every look (e2e/tab-colors.spec.ts).
                color &&
                  (active
                    ? 'bg-[color-mix(in_oklab,var(--tab-color)_28%,var(--background))] dark:bg-[color-mix(in_oklab,var(--tab-color)_55%,var(--background))]'
                    : 'text-foreground dark:text-foreground/80 bg-[color-mix(in_oklab,var(--tab-color)_16%,transparent)] hover:bg-[color-mix(in_oklab,var(--tab-color)_22%,transparent)] dark:bg-[color-mix(in_oklab,var(--tab-color)_32%,transparent)] dark:hover:bg-[color-mix(in_oklab,var(--tab-color)_42%,transparent)]'),
                color && selected && 'after:bg-(--tab-color)',
                color && shown && 'after:bg-(--tab-color)/50',
                dragged && 'opacity-50',
              )}
              onpointerdown={(e) => drag?.press(e, { id: key, group: groupId, label: title })}
            >
              <button
                type="button"
                role="tab"
                id={analytics ? ANALYTICS_TAB_ID : tabId(key)}
                data-tab={t?.sessionId}
                data-tab-key={key}
                data-chat-key={t ? key : undefined}
                data-shown={shown || undefined}
                aria-selected={active}
                aria-controls={panelId}
                tabindex={active ? 0 : -1}
                title={t
                  ? `${t.title} · ${formatCombos(shortcut('tab-close-click').combos).join(
                      ' or ',
                    )} to close${
                      selected
                        ? ` · ${formatCombos(shortcut('chat-rename').combos).join(' or ')} to rename`
                        : ''
                    }`
                  : undefined}
                class="focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pr-1 pl-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onclick={() => tabs.activate(key)}
                onmousedown={(e) => e.button === 1 && e.preventDefault()}
                onauxclick={(e) => onAux(e, key)}
              >
                {#if t}
                  <StatusIcon status={t.status} raw={t.raw} />
                  <span class="min-w-0 truncate">{t.title}</span>
                  {#if t.running > 0}
                    <RunningBadge count={t.running} compact />
                  {/if}
                  {#if t.scheduled.length > 0}
                    <ScheduledBadge sends={t.scheduled} now={usage.now} />
                  {/if}
                {:else if !analytics}
                  <MessageCircleIcon class="size-3.5 shrink-0" aria-hidden="true" />
                  <span class="truncate">ChatGPT</span>
                {:else}
                  <ChartColumnIcon class="size-3.5 shrink-0" aria-hidden="true" />
                  <span class="truncate">Analytics</span>
                {/if}
              </button>
              <IconButton
                label="Close {title}"
                shortcut={selected ? shortcut('tab-close').combos[0] : undefined}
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
        {@render tabMenu(key, i, active)}
      </ContextMenu.Root>
    {/each}
  </div>
  <div class="flex shrink-0 items-center justify-center gap-0.5 px-1">
    {#if switcher}
      <IconButton
        label="Quick switcher"
        shortcut={shortcut('quick-switcher').combos[0]}
        onclick={() => (interaction.switcherOpen = true)}><SearchIcon /></IconButton
      >
    {/if}
    <IconButton label="New chat" shortcut={shortcut('new-chat').combos[0]} onclick={addChat}>
      <PlusIcon />
    </IconButton>
  </div>
</div>

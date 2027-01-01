<script lang="ts">
  import MessagesSquareIcon from '@lucide/svelte/icons/messages-square';
  import ChatGPTView from '#lib/components/chatgpt/ChatGPTView.svelte';
  import AnalyticsView from '#lib/components/analytics/AnalyticsView.svelte';
  import ChatView from '#lib/components/chat/ChatView.svelte';
  import InScope from '#lib/components/InScope.svelte';
  import { TabDrag } from '#lib/layout/tab-drag.svelte.js';
  import { useApp } from '#lib/state/context.js';
  import type { Group, Layout } from '#lib/state/layout.svelte.js';
  import { parseChatKey } from '#lib/state/refs.js';
  import { ANALYTICS_TAB, CHATGPT_TAB, type TopTab } from '#lib/state/tabs.svelte.js';
  import { formatShortcut, shortcut } from '#lib/shortcuts.js';
  import { ANALYTICS_TAB_ID, tabId } from './chat-info';
  import GroupView from './GroupView.svelte';
  import LayoutView from './LayoutView.svelte';
  import TabKeys, { startNewChat } from './TabKeys.svelte';
  import TabsBar from './TabsBar.svelte';

  /**
   * The right column: the chat tabs in editor groups (editor groups spec §1),
   * each group its own tab row above its active tab's view: a chat, shown
   * inside its machine's scope, or (v1.3) the Analytics view. A tab of a
   * machine whose scope is not there yet (restored before the machine is
   * known) stays empty. Clicking or moving the focus into a group makes it the
   * focused one; its chat is "the chat" for shortcuts and the window title.
   *
   * The window's tab keys are heard here, once whatever the groups (`TabKeys`).
   */
  const app = useApp();
  const { tabs, scopes } = app;

  const drag = new TabDrag({
    canSplit: (id, group, edge) => tabs.canSplit(id, group, edge),
    drop: (id, target) => tabs.drop(id, target),
  });

  const newChat = (): void => startNewChat(app);

  /** The group at the top right holds the quick switcher's button. */
  const topRight = $derived.by(() => {
    let n: Layout<TopTab> = tabs.layout.root;
    while (n.kind === 'split') n = n.dir === 'row' ? n.children.at(-1)! : n.children[0]!;
    return n.id;
  });
  const single = $derived(tabs.layout.groups.length === 1);
  /** One group's panel: `chat-panel` alone, as before groups. */
  const panelOf = (g: Group<TopTab>): string => (single ? 'chat-panel' : `chat-panel-${g.id}`);
</script>

<TabKeys />

{#snippet chat(key: string)}
  {@const r = parseChatKey(key)}
  {@const s = r ? scopes.get(r.machineId) : undefined}
  {#if r && s}
    {#key s}
      <InScope scope={s}>
        <ChatView ref={r} />
      </InScope>
    {/key}
  {/if}
{/snippet}

<LayoutView layout={tabs.layout} {drag} label="Resize chats">
  {#snippet group(g)}
    {@const focused = g.id === tabs.layout.focused}
    <GroupView
      id={g.id}
      {drag}
      {focused}
      focusTick={tabs.layout.focusTick}
      onFocus={() => tabs.layout.focus(g.id)}
    >
      {#snippet tabRow()}
        <TabsBar
          groupId={g.id}
          {drag}
          {newChat}
          switcher={g.id === topRight}
          panelId={panelOf(g)}
          keys={false}
        />
      {/snippet}
      {#if g.active === ANALYTICS_TAB}
        <div
          role="tabpanel"
          id={panelOf(g)}
          aria-labelledby={ANALYTICS_TAB_ID}
          tabindex="-1"
          data-focused={(!single && focused) || undefined}
          class="flex min-h-0 flex-1 flex-col outline-none"
        >
          <AnalyticsView />
        </div>
      {:else if g.active}
        <div
          role="tabpanel"
          id={panelOf(g)}
          aria-labelledby={tabId(g.active)}
          tabindex="-1"
          data-focused={(!single && focused) || undefined}
          class="flex min-h-0 flex-1 flex-col outline-none"
        >
          {#if g.active === CHATGPT_TAB}
            <ChatGPTView />
          {:else}
            {#each [tabs.displayed(g.active)] as visible (visible)}
              {@render chat(visible)}
            {/each}
          {/if}
        </div>
      {:else}
        <div
          class="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2"
        >
          <MessagesSquareIcon class="size-8 opacity-40" aria-hidden="true" />
          <p class="text-sm">
            Select a chat or press {formatShortcut(shortcut('quick-switcher').combos[0]!)}
          </p>
          <p class="text-xs">
            {formatShortcut(shortcut('shortcuts').combos[0]!)} shows every keyboard shortcut
          </p>
        </div>
      {/if}
    </GroupView>
  {/snippet}
</LayoutView>

<script lang="ts">
  import MessagesSquareIcon from '@lucide/svelte/icons/messages-square';
  import AnalyticsView from '#lib/components/analytics/AnalyticsView.svelte';
  import ChatView from '#lib/components/chat/ChatView.svelte';
  import InScope from '#lib/components/InScope.svelte';
  import { isPhone } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { parseChatKey } from '#lib/state/refs.js';
  import { formatShortcut, shortcut } from '#lib/shortcuts.js';
  import { cn } from '#lib/utils.js';
  import { ANALYTICS_TAB_ID, panelId, tabId } from './chat-info';
  import SplitPanes from './SplitPanes.svelte';

  /**
   * The right column's content: the active tab's chat, shown inside its
   * machine's scope, or (v1.3) the Analytics view. A tab of a machine whose
   * scope is not there yet (restored before the machine is known) stays empty.
   *
   * Side by side (files-in-chat spec, not on the phone): each chat of the split
   * is a whole chat view in its own pane. Clicking or moving the focus into a
   * pane makes it the focused one (the active chat), marked by a line along
   * its top like the selected tab's.
   */
  const { tabs, scopes } = useApp();
  const ref = $derived(tabs.active ? parseChatKey(tabs.active) : null);
  const scope = $derived(ref ? scopes.get(ref.machineId) : undefined);
  const split = $derived(isPhone ? null : tabs.split);

  const focusPane = (key: string): void => {
    if (tabs.active !== key) tabs.activate(key);
  };
</script>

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

{#if tabs.analyticsShown}
  <div
    role="tabpanel"
    id="chat-panel"
    aria-labelledby={ANALYTICS_TAB_ID}
    tabindex="-1"
    class="flex min-h-0 flex-1 flex-col outline-none"
  >
    <AnalyticsView />
  </div>
{:else if split}
  <SplitPanes
    count={split.keys.length === 3 ? 3 : 2}
    sizes={split.sizes}
    onSizes={tabs.setSplitSizes}
    onFits={tabs.setSplitFits}
    keys={split.keys}
    focused={split.keys.indexOf(split.focused)}
    label="Resize chats"
  >
    {#snippet pane(i)}
      {@const key = split.keys[i]}
      {#if key}
        {@const focused = key === split.focused}
        <div
          role="tabpanel"
          id={panelId(key, split)}
          aria-labelledby={tabId(key)}
          tabindex="-1"
          data-focused={focused || undefined}
          class={cn(
            'relative flex min-h-0 flex-1 flex-col outline-none',
            focused &&
              'after:bg-primary after:pointer-events-none after:absolute after:inset-x-0 after:top-0 after:z-20 after:h-0.5',
          )}
          onpointerdowncapture={() => focusPane(key)}
          onfocusin={() => focusPane(key)}
        >
          {@render chat(key)}
        </div>
      {/if}
    {/snippet}
  </SplitPanes>
{:else if tabs.active}
  <div
    role="tabpanel"
    id="chat-panel"
    aria-labelledby={tabId(tabs.active)}
    tabindex="-1"
    class="flex min-h-0 flex-1 flex-col outline-none"
  >
    {#key tabs.active}
      {#if ref && scope}
        {#key scope}
          <InScope {scope}>
            <ChatView {ref} />
          </InScope>
        {/key}
      {/if}
    {/key}
  </div>
{:else}
  <div class="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
    <MessagesSquareIcon class="size-8 opacity-40" aria-hidden="true" />
    <p class="text-sm">
      Select a chat or press {formatShortcut(shortcut('quick-switcher').combos[0]!)}
    </p>
    <p class="text-xs">
      {formatShortcut(shortcut('shortcuts').combos[0]!)} shows every keyboard shortcut
    </p>
  </div>
{/if}

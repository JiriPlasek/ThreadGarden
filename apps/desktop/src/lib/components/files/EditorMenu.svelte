<script lang="ts">
  import type { Snippet } from 'svelte';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import { shortcut } from '#lib/shortcuts.js';

  /**
   * The right-click menu of a file or diff tab's text (Claude in Threadgarden):
   * Add to chat, and Copy (the selection, or the cursor's line, as VS Code
   * copies). Without `onAddToChat` (the chat takes nothing now) the system's
   * own menu shows instead.
   */
  let {
    onAddToChat,
    onCopy,
    children,
  }: {
    onAddToChat?: () => void;
    onCopy: () => void;
    children: Snippet;
  } = $props();
</script>

<ContextMenu.Root>
  <ContextMenu.Trigger disabled={!onAddToChat}>
    {#snippet child({ props })}
      <div {...props} class="contents">
        {@render children()}
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Content class="min-w-44">
    <ContextMenu.Item class="py-1 text-xs" onSelect={() => onAddToChat?.()}>
      Add to chat
      <ShortcutHint combos={shortcut('file-add-to-chat').combos} />
    </ContextMenu.Item>
    <ContextMenu.Item class="py-1 text-xs" onSelect={onCopy}>Copy</ContextMenu.Item>
  </ContextMenu.Content>
</ContextMenu.Root>

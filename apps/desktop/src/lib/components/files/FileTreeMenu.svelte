<script lang="ts">
  import CopyIcon from '@lucide/svelte/icons/copy';
  import FilePlusIcon from '@lucide/svelte/icons/file-plus';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import FolderPlusIcon from '@lucide/svelte/icons/folder-plus';
  import PanelRightIcon from '@lucide/svelte/icons/panel-right';
  import PencilIcon from '@lucide/svelte/icons/pencil';
  import Trash2Icon from '@lucide/svelte/icons/trash-2';
  import type { Component, Snippet } from 'svelte';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { cn } from '#lib/utils.js';
  import type { MenuAction, MenuItem } from './file-actions';

  /**
   * The Files tree's menu (file actions): on the desktop, the right-click
   * menu of the tree (`children`, its rows and the empty space below them;
   * `onTarget` hears what was right-clicked before it opens); on the phone
   * (`sheet`), the same items as a sheet from the bottom, opened by a long
   * press (`sheetOpen`). `note`: why the edit items are off.
   */
  let {
    items,
    note = null,
    onSelect,
    onTarget,
    onClosed,
    sheet = false,
    sheetOpen = $bindable(false),
    menuOpen = $bindable(false),
    title = '',
    class: className,
    children,
  }: {
    items: MenuItem[];
    note?: string | null;
    onSelect: (action: MenuAction) => void;
    /** A right-click inside the tree: what it was on (before the menu opens). */
    onTarget?: (e: MouseEvent) => void;
    /** The menu closed without an action that took the focus. */
    onClosed?: () => void;
    sheet?: boolean;
    sheetOpen?: boolean;
    /** The desktop menu is open. */
    menuOpen?: boolean;
    /** The sheet's heading: the item's name. */
    title?: string;
    class?: string;
    children: Snippet;
  } = $props();

  const ICONS: Record<MenuAction, Component> = {
    open: FileTextIcon,
    'open-side': PanelRightIcon,
    'new-file': FilePlusIcon,
    'new-folder': FolderPlusIcon,
    rename: PencilIcon,
    delete: Trash2Icon,
    'copy-path': CopyIcon,
    'copy-relative': CopyIcon,
    reveal: FolderOpenIcon,
  };

  /** An item was chosen: the action decides where the focus goes. */
  let acted = false;
  const choose = (action: MenuAction): void => {
    acted = true;
    sheetOpen = false;
    onSelect(action);
  };
</script>

{#if sheet}
  <div class={className}>{@render children()}</div>
  <Dialog.Root
    bind:open={sheetOpen}
    onOpenChange={(open) => {
      if (open) acted = false;
      else if (!acted) onClosed?.();
    }}
  >
    <Dialog.Content
      showCloseButton={false}
      class="top-auto bottom-0 left-0 max-w-full translate-x-0 translate-y-0 gap-0 rounded-t-xl rounded-b-none p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:max-w-full"
      onCloseAutoFocus={(e) => e.preventDefault()}
    >
      <Dialog.Title class="truncate px-3 pt-1 pb-2 text-sm font-semibold">{title}</Dialog.Title>
      <div role="menu" aria-label={title} class="flex flex-col">
        {#each items as it, i (it.action)}
          {@const Icon = ICONS[it.action]}
          {#if i > 0 && items[i - 1]!.group !== it.group}
            <div role="separator" class="bg-border mx-2 my-1 h-px"></div>
          {/if}
          <button
            type="button"
            role="menuitem"
            disabled={it.disabled}
            aria-disabled={it.disabled || undefined}
            class={cn(
              'hover:bg-accent flex min-h-11 items-center gap-3 rounded-md px-3 text-left text-sm',
              it.disabled && 'opacity-50',
            )}
            onclick={() => choose(it.action)}
          >
            <Icon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <span>{it.label}</span>
          </button>
        {/each}
      </div>
      {#if note}
        <p class="text-muted-foreground px-3 pt-2 pb-1 text-xs">{note}</p>
      {/if}
    </Dialog.Content>
  </Dialog.Root>
{:else}
  <ContextMenu.Root
    bind:open={menuOpen}
    onOpenChange={(open) => {
      if (open) acted = false;
    }}
  >
    <ContextMenu.Trigger>
      {#snippet child({ props })}
        <div {...props} class={className} oncontextmenucapture={onTarget}>
          {@render children()}
        </div>
      {/snippet}
    </ContextMenu.Trigger>
    <ContextMenu.Content
      class="min-w-52"
      onCloseAutoFocus={(e) => {
        // An action puts the focus where it belongs (a name field, an editor).
        e.preventDefault();
        if (!acted) onClosed?.();
      }}
    >
      {#each items as it, i (it.action)}
        {@const Icon = ICONS[it.action]}
        {#if i > 0 && items[i - 1]!.group !== it.group}
          <ContextMenu.Separator />
        {/if}
        <ContextMenu.Item
          class="py-1 text-xs"
          disabled={it.disabled}
          onSelect={() => choose(it.action)}
        >
          <Icon class="size-3.5" aria-hidden="true" />
          <span>{it.label}</span>
          {#if it.keys}
            <ContextMenu.Shortcut>{it.keys}</ContextMenu.Shortcut>
          {/if}
        </ContextMenu.Item>
      {/each}
      {#if note}
        <ContextMenu.Separator />
        <p class="text-muted-foreground max-w-60 px-2 py-1 text-xs">{note}</p>
      {/if}
    </ContextMenu.Content>
  </ContextMenu.Root>
{/if}

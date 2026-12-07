<script lang="ts" module>
  /** A file to choose: at a line, with that line's text, where known. */
  export type FilePickItem = { path: string; line?: number; column?: number; preview?: string };

  let pickers = 0;
</script>

<script lang="ts">
  import PickerKeyHints from '#lib/components/PickerKeyHints.svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { baseName, parentOf } from '#lib/files/paths.js';
  import { formatShortcut, shortcut } from '#lib/shortcuts.js';
  import { cn } from '#lib/utils.js';
  import FileTypeIcon from './FileTypeIcon.svelte';

  /**
   * Chooses one of several files, styled like quick open: a path link that
   * several files end with, a name defined in several places. Shown while
   * mounted. Arrows move, Enter (or a click) picks, Esc cancels and the
   * focus goes back where it was. `more`: how many files there are past
   * `items`, found with quick open.
   */
  let {
    items,
    title = 'Choose a file',
    more,
    onPick,
    onCancel,
  }: {
    items: FilePickItem[];
    title?: string;
    more?: number | undefined;
    onPick: (item: FilePickItem) => void;
    onCancel: () => void;
  } = $props();

  const uid = `file-picker-${++pickers}`;
  let open = $state(true);
  let active = $state(0);
  let list = $state<HTMLElement | null>(null);
  /** Picked: the focus goes to the file, not back where it was. */
  let picked = false;

  const optionId = (i: number): string => `${uid}-option-${i}`;

  const pick = (item: FilePickItem | undefined): void => {
    if (!item || picked) return;
    picked = true;
    open = false;
    onPick(item);
  };

  const move = (delta: number): void => {
    if (items.length === 0) return;
    active = (active + delta + items.length) % items.length;
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Home') active = 0;
    else if (e.key === 'End') active = Math.max(items.length - 1, 0);
    else if (e.key === 'Enter' && !e.isComposing) pick(items[active]);
    else return;
    e.preventDefault();
  };
</script>

<Dialog.Root
  bind:open
  onOpenChange={(o) => {
    if (!o && !picked) onCancel();
  }}
>
  <Dialog.Content
    showCloseButton={false}
    class="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
    onOpenAutoFocus={(e) => {
      e.preventDefault();
      list?.focus();
    }}
    onCloseAutoFocus={(e) => {
      if (picked) e.preventDefault();
    }}
  >
    <Dialog.Title class="border-b px-3 py-2.5 text-sm font-medium">{title}</Dialog.Title>
    <Dialog.Description class="sr-only">Choose one to open it.</Dialog.Description>
    <ul
      bind:this={list}
      role="listbox"
      aria-label={title}
      tabindex="0"
      aria-activedescendant={items.length > 0 ? optionId(active) : undefined}
      class="max-h-[min(60vh,28rem)] overflow-y-auto p-1 outline-none [scrollbar-width:thin]"
      onkeydown={onKey}
    >
      {#each items as item, i (`${item.path}:${item.line ?? ''}:${i}`)}
        {@const folder = parentOf(item.path)}
        <!-- Keyboard selection happens on the list (arrows, Enter); a click picks directly. -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={optionId(i)}
          role="option"
          aria-selected={i === active}
          data-path={item.path}
          title={item.line === undefined ? item.path : `${item.path}:${item.line}`}
          class={cn(
            'flex cursor-pointer flex-col rounded-md px-2 py-1 text-sm',
            i === active && 'bg-accent text-accent-foreground',
          )}
          onmousemove={() => (active = i)}
          onclick={() => pick(item)}
        >
          <span class="flex min-w-0 items-center gap-2">
            <FileTypeIcon path={item.path} class="size-4" />
            <span class="shrink-0 truncate"
              >{baseName(item.path)}{#if item.line !== undefined}<span class="text-muted-foreground"
                  >:{item.line}</span
                >{/if}</span
            >
            {#if folder}
              <span class="text-muted-foreground min-w-0 truncate text-xs">{folder}</span>
            {/if}
          </span>
          {#if item.preview}
            <span class="text-muted-foreground truncate pl-6 font-mono text-xs"
              >{item.preview.trim()}</span
            >
          {/if}
        </li>
      {/each}
    </ul>
    {#if more}
      <p class="text-muted-foreground border-t px-3 py-1.5 text-xs">
        {more} more: use {formatShortcut(shortcut('quick-open').combos[0]!)}
      </p>
    {/if}
    <PickerKeyHints switcher />
  </Dialog.Content>
</Dialog.Root>

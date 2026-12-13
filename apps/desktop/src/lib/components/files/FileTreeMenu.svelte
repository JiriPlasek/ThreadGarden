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
    /**
     * A right-click (a long press) inside the tree: what it was on, before the
     * menu opens. `false`: no menu there.
     */
    onTarget?: (e: MouseEvent) => boolean | void;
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
    onSelect(action);
  };

  /**
   * The sheet's item waits for the sheet to go: its focus trap would take
   * the focus back from a name field (and the field's blur cancels it).
   */
  let chosen: MenuAction | null = null;
  const chooseInSheet = (action: MenuAction): void => {
    chosen = action;
    sheetOpen = false;
  };
  const sheetGone = (e: Event): void => {
    e.preventDefault();
    const action = chosen;
    chosen = null;
    if (action) choose(action);
    else onClosed?.();
  };

  // ── the phone: a long press opens the sheet ─────────────────────────────
  const LONG_PRESS_MS = 500;
  /** How far a finger may drift before it counts as a scroll. */
  const SLOP_PX = 10;
  let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
  /**
   * The long press opened the sheet: the click that ends it does nothing,
   * wherever it lands (under the finger may now be one of the sheet's items).
   */
  let pressed = false;
  /** When the finger of that press lifted (0: still down). */
  let liftedAt = 0;
  const CLICK_AFTER_LIFT_MS = 500;
  /** The press is forgotten this long after the finger lifted, click or not. */
  const FORGET_AFTER_LIFT_MS = 1000;
  let forgetTimer: ReturnType<typeof setTimeout> | undefined;

  const forget = (): void => {
    pressed = false;
    liftedAt = 0;
    clearTimeout(forgetTimer);
  };

  const cancelPress = (): void => {
    if (press) clearTimeout(press.timer);
    press = null;
  };

  const onPointerUp = (): void => {
    cancelPress();
    if (pressed && liftedAt === 0) {
      liftedAt = Date.now();
      forgetTimer = setTimeout(forget, FORGET_AFTER_LIFT_MS);
    }
  };

  /**
   * A new touch anywhere (the sheet's own items too): its tap counts, even
   * when the press's pointerup never came.
   */
  const onAnyPointerDown = (): void => {
    if (pressed) forget();
  };

  const onPointerDown = (e: PointerEvent): void => {
    cancelPress();
    forget();
    if (e.pointerType === 'mouse' || e.isPrimary === false) return;
    press = {
      x: e.clientX,
      y: e.clientY,
      timer: setTimeout(() => {
        press = null;
        if (onTarget?.(e) === false) return;
        pressed = true;
        sheetOpen = true;
      }, LONG_PRESS_MS),
    };
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > SLOP_PX) cancelPress();
  };

  const onClick = (e: MouseEvent): void => {
    if (!pressed) return;
    const late = liftedAt !== 0 && Date.now() - liftedAt > CLICK_AFTER_LIFT_MS;
    forget();
    if (late) return;
    e.preventDefault();
    e.stopPropagation();
  };

  /**
   * The press is heard on the element itself, in the capture phase (Svelte's
   * delegated handlers at the root hear some pointer events late or not at
   * all); the click that ends it, on the whole page.
   */
  const longPress = (el: HTMLElement): (() => void) => {
    const listeners = [
      ['pointerdown', onPointerDown],
      ['pointermove', onPointerMove],
      ['pointerup', onPointerUp],
      ['pointercancel', onPointerUp],
      ['contextmenu', (e: Event) => e.preventDefault()],
    ] as const;
    for (const [type, fn] of listeners) el.addEventListener(type, fn as EventListener, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('pointerdown', onAnyPointerDown, true);
    return () => {
      cancelPress();
      forget();
      for (const [type, fn] of listeners) el.removeEventListener(type, fn as EventListener, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('pointerdown', onAnyPointerDown, true);
    };
  };
</script>

{#if sheet}
  <!-- The long press is the phone's right-click: the system's own menu stays away. -->
  <div class={cn(className, '[-webkit-touch-callout:none]')} {@attach longPress}>
    {@render children()}
  </div>
  <Dialog.Root bind:open={sheetOpen}>
    <Dialog.Content
      showCloseButton={false}
      class="top-auto bottom-0 left-0 max-w-full translate-x-0 translate-y-0 gap-0 rounded-t-xl rounded-b-none p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:max-w-full"
      onCloseAutoFocus={sheetGone}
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
            onclick={() => chooseInSheet(it.action)}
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
    <!--
      Inert once closed: while it fades out, its items would still take the
      focus when the mouse passes over them (and leaving one focuses the menu),
      from the name field the action just opened, whose blur cancels it.
    -->
    <ContextMenu.Content
      class="min-w-52"
      inert={!menuOpen}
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

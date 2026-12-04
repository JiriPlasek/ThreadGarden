<script lang="ts">
  import { tick } from 'svelte';
  import Columns2Icon from '@lucide/svelte/icons/columns-2';
  import FileIcon from '@lucide/svelte/icons/file';
  import GitCompareIcon from '@lucide/svelte/icons/git-compare';
  import MessageSquareIcon from '@lucide/svelte/icons/message-square';
  import SquareIcon from '@lucide/svelte/icons/square';
  import XIcon from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import { isPhone } from '#lib/native.js';
  import { tabLabels } from '#lib/files/paths.js';
  import { shortcut } from '#lib/shortcuts.js';
  import { SPLIT_MAX } from '#lib/state/tabs.svelte.js';
  import { CHAT_TAB, type Workspace, type WorkspaceTab } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * A chat's own tabs (files in a chat, spec "The chat's tab row"), under its
   * header: the chat first and fixed, then its file and diff tabs. A tab
   * closes with ×, a middle click or Ctrl/Cmd+W (asking first when it has
   * unsaved edits: ● marks those); a drag or Ctrl+Shift+Left/Right moves it.
   * A right-click offers Close, Close others, Close to the right and, for a
   * file on This PC, Open in editor.
   *
   * Side by side (as the chat tabs above, not on the phone): Ctrl/Cmd+click
   * picks tabs (the chat's too; Esc drops them); with two or three picked,
   * "Side by side" shows them next to each other. A tab's right-click menu
   * offers it too, with the tabs on screen. Tabs side by side read as shown,
   * the focused pane's as the selected tab; "Unsplit" goes back to one. While
   * chats are side by side above, the split waits and the row shows one tab
   * at a time.
   */
  let {
    workspace,
    panelId,
    onOpenLocal,
  }: {
    workspace: Workspace;
    /** The element a tab shows (`aria-controls`). */
    panelId: (tabId: string) => string;
    /** "Open in editor" for a file (This PC only). */
    onOpenLocal?: (path: string) => void;
  } = $props();

  const split = $derived(workspace.shownSplit);

  /** A click shows the tab; with Ctrl/Cmd it picks the tab for side by side instead. */
  const onTabClick = (e: MouseEvent, id: string): void => {
    if ((e.ctrlKey || e.metaKey) && !isPhone) workspace.toggleSelect(id);
    else workspace.activate(id);
  };

  const sideBySideTitle = $derived(
    workspace.canSideBySide
      ? `Show the ${workspace.selection.length} picked tabs side by side`
      : `Up to ${SPLIT_MAX} tabs side by side`,
  );

  const onWindowKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || workspace.selection.length === 0 || e.defaultPrevented) return;
    // A dialog or menu closes first.
    if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
    workspace.clearSelection();
  };

  const labels = $derived(
    tabLabels(workspace.tabs.flatMap((t) => (t.kind === 'chat' ? [] : [t.path]))),
  );
  const labelOf = (t: WorkspaceTab): string =>
    t.kind === 'chat' ? 'Chat' : (labels.get(t.path) ?? t.path);

  let tablist = $state<HTMLDivElement | null>(null);

  const tabEl = (id: string): HTMLElement | undefined =>
    [...(tablist?.querySelectorAll<HTMLElement>('[data-workspace-tab]') ?? [])].find(
      (x) => x.dataset.workspaceTab === id,
    );

  $effect(() => {
    const active = workspace.active;
    void tick().then(() =>
      tabEl(active)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }),
    );
  });

  const focusTab = (id: string): void => {
    workspace.activate(id);
    void tick().then(() => tabEl(id)?.focus());
  };

  const close = (id: string): void => {
    void workspace.close(id);
  };

  const onKey = (e: KeyboardEvent): void => {
    const id = e.target instanceof HTMLElement ? e.target.dataset.workspaceTab : undefined;
    const ids = workspace.tabs.map((t) => t.id);
    const i = ids.indexOf(id ?? workspace.active);
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && id && id !== CHAT_TAB) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const by = e.key === 'ArrowLeft' ? -1 : 1;
        if (i + by < 1 || i + by >= ids.length) return;
        workspace.move(id, by < 0 ? ids[i - 1]! : (ids[i + 2] ?? null));
        void tick().then(() => tabEl(id)?.focus());
        return;
      }
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const n = ids.length;
    let next: number;
    if (e.key === 'ArrowRight') next = (i + 1) % n;
    else if (e.key === 'ArrowLeft') next = (i - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Delete' && id && id !== CHAT_TAB) {
      e.preventDefault();
      close(id);
      return;
    } else return;
    e.preventDefault();
    focusTab(ids[next]!);
  };

  const onAux = (e: MouseEvent, id: string): void => {
    if (e.button !== 1 || id === CHAT_TAB) return;
    e.preventDefault();
    close(id);
  };
</script>

<svelte:window onkeydown={onWindowKey} />

<div class={cn('bg-muted/30 flex shrink-0 border-b', isPhone ? 'h-11' : 'h-8')} data-chat-tab-row>
  <div
    bind:this={tablist}
    role="tablist"
    aria-label="Chat and files"
    tabindex="-1"
    class="scroll-fade flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]"
    use:dragScroll={{ onMove: workspace.move }}
    onkeydown={onKey}
  >
    {#each workspace.tabs as t, i (t.id)}
      {@const active = t.id === workspace.active}
      {@const dirty = workspace.dirty(t.id)}
      {@const label = labelOf(t)}
      {@const name = t.kind === 'diff' ? `Changes to ${label}` : label}
      <!-- Side by side but not focused: on screen, its top line quieter than the focused one's. -->
      {@const inSplit = split?.tabs.includes(t.id) === true}
      {@const shown = inSplit && !active}
      {@const picked = workspace.selection.includes(t.id)}
      {@const together = workspace.sideBySideWith(t.id)}
      {@const sideBySide =
        !isPhone &&
        !workspace.paused &&
        (picked || !inSplit) &&
        together.length >= 2 &&
        together.length <= SPLIT_MAX}
      <ContextMenu.Root>
        <ContextMenu.Trigger disabled={t.kind === 'chat' && !sideBySide && !inSplit}>
          {#snippet child({ props })}
            <div
              {...props}
              role="presentation"
              data-reorder-key={t.kind === 'chat' ? undefined : t.id}
              class={cn(
                'group relative flex max-w-52 shrink-0 items-center overflow-hidden border-r',
                t.kind === 'chat' ? 'min-w-20' : 'min-w-24',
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
                data-workspace-tab={t.id}
                data-shown={inSplit || undefined}
                data-picked={picked || undefined}
                aria-selected={active}
                aria-controls={panelId(t.id)}
                aria-label={dirty ? `${name}, unsaved` : name}
                tabindex={active ? 0 : -1}
                title={t.kind === 'chat'
                  ? 'The chat'
                  : t.kind === 'diff'
                    ? `${t.path} · ${t.source === 'sinceStart' ? 'since this chat started' : 'edited in this chat'}`
                    : t.path}
                class={cn(
                  'focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pl-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset',
                  t.kind === 'chat' ? 'pr-3' : 'pr-1',
                )}
                onclick={(e) => onTabClick(e, t.id)}
                onmousedown={(e) => e.button === 1 && e.preventDefault()}
                onauxclick={(e) => onAux(e, t.id)}
              >
                {#if t.kind === 'chat'}
                  <MessageSquareIcon class="size-3.5 shrink-0" aria-hidden="true" />
                {:else if t.kind === 'diff'}
                  <GitCompareIcon class="size-3.5 shrink-0" aria-hidden="true" />
                {:else}
                  <FileIcon class="size-3.5 shrink-0" aria-hidden="true" />
                {/if}
                <span class="min-w-0 truncate">{label}</span>
                {#if dirty && isPhone}
                  <span class="bg-foreground/70 size-2 shrink-0 rounded-full" aria-hidden="true"
                  ></span>
                {/if}
              </button>
              {#if t.kind !== 'chat' && isPhone}
                <IconButton label="Close {label}" tabindex={-1} onclick={() => close(t.id)}>
                  <XIcon class="size-3.5" aria-hidden="true" />
                </IconButton>
              {:else if t.kind !== 'chat'}
                <span class="relative mr-1 flex size-5 shrink-0 items-center justify-center">
                  {#if dirty}
                    <span
                      class="bg-foreground/70 size-2 rounded-full group-hover:invisible"
                      aria-hidden="true"
                      data-unsaved
                    ></span>
                  {/if}
                  <IconButton
                    label="Close {label}"
                    shortcut={active ? shortcut('tab-close').combos[0] : undefined}
                    tabindex={-1}
                    class={cn(
                      'absolute inset-0 size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                      active && !dirty && 'opacity-60',
                    )}
                    onclick={() => close(t.id)}
                    onauxclick={(e) => onAux(e, t.id)}
                  >
                    <XIcon class="size-3.5" aria-hidden="true" />
                  </IconButton>
                </span>
              {/if}
            </div>
          {/snippet}
        </ContextMenu.Trigger>
        {#if t.kind === 'chat'}
          <!-- The chat tab can't close: its menu only puts it side by side. -->
          <ContextMenu.Content class="min-w-40">
            {#if sideBySide}
              <ContextMenu.Item
                class="py-1 text-xs"
                onSelect={() => workspace.sideBySide(together)}
              >
                Side by side
              </ContextMenu.Item>
            {:else if inSplit}
              <ContextMenu.Item class="py-1 text-xs" onSelect={workspace.unsplit}>
                Unsplit
              </ContextMenu.Item>
            {/if}
          </ContextMenu.Content>
        {:else}
          <ContextMenu.Content class="min-w-40">
            <ContextMenu.Item class="py-1 text-xs" onSelect={() => close(t.id)}>
              Close
              {#if active}<ShortcutHint combos={shortcut('tab-close').combos} />{/if}
            </ContextMenu.Item>
            <ContextMenu.Item
              class="py-1 text-xs"
              disabled={workspace.tabs.length <= 2}
              onSelect={() => void workspace.closeOthers(t.id)}
            >
              Close others
            </ContextMenu.Item>
            <ContextMenu.Item
              class="py-1 text-xs"
              disabled={i >= workspace.tabs.length - 1}
              onSelect={() => void workspace.closeToRight(t.id)}
            >
              Close to the right
            </ContextMenu.Item>
            {#if sideBySide}
              <ContextMenu.Separator />
              <ContextMenu.Item
                class="py-1 text-xs"
                onSelect={() => workspace.sideBySide(together)}
              >
                Side by side
              </ContextMenu.Item>
            {:else if inSplit}
              <ContextMenu.Separator />
              <ContextMenu.Item class="py-1 text-xs" onSelect={workspace.unsplit}>
                Unsplit
              </ContextMenu.Item>
            {/if}
            {#if onOpenLocal}
              {@const path = t.path}
              <ContextMenu.Separator />
              <ContextMenu.Item class="py-1 text-xs" onSelect={() => onOpenLocal(path)}>
                Open in editor
              </ContextMenu.Item>
            {/if}
          </ContextMenu.Content>
        {/if}
      </ContextMenu.Root>
    {/each}
  </div>
  {#if !isPhone && !workspace.paused}
    <div class="flex shrink-0 items-center justify-center px-1">
      {#if workspace.selection.length >= 2}
        <Button
          variant="ghost"
          size="xs"
          class="text-muted-foreground hover:text-foreground"
          title={sideBySideTitle}
          disabled={!workspace.canSideBySide}
          onclick={() => workspace.sideBySide()}
        >
          <Columns2Icon aria-hidden="true" />Side by side
        </Button>
      {:else if split}
        <Button
          variant="ghost"
          size="xs"
          class="text-muted-foreground hover:text-foreground"
          title="Show only the focused tab"
          onclick={workspace.unsplit}
        >
          <SquareIcon aria-hidden="true" />Unsplit
        </Button>
      {/if}
    </div>
  {/if}
</div>

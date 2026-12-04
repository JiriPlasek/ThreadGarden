<script lang="ts">
  import { tick } from 'svelte';
  import FileIcon from '@lucide/svelte/icons/file';
  import GitCompareIcon from '@lucide/svelte/icons/git-compare';
  import MessageSquareIcon from '@lucide/svelte/icons/message-square';
  import XIcon from '@lucide/svelte/icons/x';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import { isPhone } from '#lib/native.js';
  import { tabLabels } from '#lib/files/paths.js';
  import { shortcut } from '#lib/shortcuts.js';
  import { CHAT_TAB, type Workspace, type WorkspaceTab } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * A chat's own tabs (files in a chat, spec "The chat's tab row"), under its
   * header: the chat first and fixed, then its file and diff tabs. A tab
   * closes with ×, a middle click or Ctrl/Cmd+W (asking first when it has
   * unsaved edits: ● marks those); a drag or Ctrl+Shift+Left/Right moves it.
   * A right-click offers Close, Close others, Close to the right and, for a
   * file on This PC, Open in editor.
   */
  let {
    workspace,
    panelId,
    onOpenLocal,
  }: {
    workspace: Workspace;
    /** The element the tabs show (`aria-controls`). */
    panelId: string;
    /** "Open in editor" for a file (This PC only). */
    onOpenLocal?: (path: string) => void;
  } = $props();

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
      <ContextMenu.Root>
        <ContextMenu.Trigger disabled={t.kind === 'chat'}>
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
                  : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
              )}
            >
              <button
                type="button"
                role="tab"
                data-workspace-tab={t.id}
                aria-selected={active}
                aria-controls={panelId}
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
                onclick={() => workspace.activate(t.id)}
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
        {#if t.kind !== 'chat'}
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
</div>

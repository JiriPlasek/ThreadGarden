<script lang="ts">
  import { tick } from 'svelte';
  import Columns2Icon from '@lucide/svelte/icons/columns-2';
  import GitCompareIcon from '@lucide/svelte/icons/git-compare';
  import MessageSquareIcon from '@lucide/svelte/icons/message-square';
  import GitBranchIcon from '@lucide/svelte/icons/git-branch';
  import XIcon from '@lucide/svelte/icons/x';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import FileTypeIcon from './FileTypeIcon.svelte';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import type { TabDrag } from '#lib/layout/tab-drag.svelte.js';
  import { isPhone } from '#lib/native.js';
  import { diffSourceText, isGitSource } from '#lib/files/diff-source.js';
  import { tabLabels } from '#lib/files/paths.js';
  import { gitStatusFor } from '#lib/git/git-status.svelte.js';
  import { shortcut } from '#lib/shortcuts.js';
  import { useApp, useScope } from '#lib/state/context.js';
  import { parseChatKey } from '#lib/state/refs.js';
  import type { Edge } from '#lib/state/layout.svelte.js';
  import { runFailed } from '#lib/state/processes.svelte.js';
  import {
    CHAT_TAB,
    isPathTab,
    type PathTab,
    type Workspace,
    type WorkspaceTab,
  } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * One group of a chat's own tabs (files in a chat, spec "The chat's tab
   * row"; editor groups spec §1): the Chat tab when it is in this group (it
   * can't close, and is in one group only), and file and diff tabs. A tab
   * closes with ×, a middle click or Ctrl/Cmd+W (asking first when it has
   * unsaved edits: ● marks those); Ctrl+Shift+Left/Right moves it in the row.
   * A drag moves it (`TabDrag`): between tabs, into another group, or onto a
   * group's edge for a new group. A right-click offers Close, Close others,
   * Close to the right, Split right, Split down, Move to group and, for a file
   * on This PC, Open in editor; the row's button splits its active tab right.
   * A process's output tab is `▶ name`, with a dot while it runs, red when it
   * failed.
   *
   * On the phone (no groups) one row holds every tab (`groupId` null).
   */
  let {
    workspace,
    groupId = null,
    drag,
    panelId,
    onOpenLocal,
  }: {
    workspace: Workspace;
    /** The group shown; null: every tab, as one row (the phone). */
    groupId?: string | null;
    drag?: TabDrag;
    /** The element this row's active tab shows (`aria-controls`). */
    panelId: string;
    /** "Open in editor" for a file (This PC only). */
    onOpenLocal?: (path: string) => void;
  } = $props();

  const layout = $derived(workspace.layout);
  const group = $derived(groupId === null ? undefined : layout.group(groupId));
  const rowTabs = $derived(group ? group.tabs : workspace.tabs);
  const { tabs, workspaces } = useApp();
  // The coordinator owns this row, but each thread has its own files and
  // composer. Only the group with the Chat tab shows the thread tabs.
  const children = $derived(
    !isPhone && rowTabs.some((t) => t.kind === 'chat') ? tabs.childrenOf(workspace.key) : [],
  );
  const selectedThread = $derived(children.find((key) => tabs.displayed(workspace.key) === key));
  const active = $derived(
    selectedThread ? `thread:${selectedThread}` : group ? group.active : workspace.active,
  );
  const focused = $derived(groupId === null || layout.focused === groupId);
  const groups = $derived(layout.groups);
  const grouped = $derived(groupId !== null && !isPhone);

  /** The path a tab is named by: in the chat's folder (a git diff's too, when it is there). */
  const shownPath = (t: PathTab): string => workspace.chatPathOf(t) ?? t.path;
  const gitStatus = $derived(gitStatusFor(workspace.key));
  const labels = $derived.by(() => {
    // A git diff's name follows where git says the chat's folder is.
    void gitStatus.status;
    return tabLabels(workspace.tabs.flatMap((t) => (isPathTab(t) ? [shownPath(t)] : [])));
  });

  /** The chat's machine's processes: a process tab shows its run's state. */
  const { processes, chats } = useScope();
  const threadLabel = (key: string) => {
    const id = parseChatKey(key)!.sessionId;
    const summary = chats.get(id)?.summary ?? chats.summaryOf(id);
    const coordinator =
      chats.get(workspace.sessionId)?.summary ?? chats.summaryOf(workspace.sessionId);
    return (
      summary?.title ?? coordinator?.threads?.find((t) => t.sessionId === id)?.title ?? 'Thread'
    );
  };
  const runOf = (t: WorkspaceTab & { kind: 'process' }) => {
    const run = processes.latest(t.key);
    return { running: !!run && run.state !== 'ended', failed: !!run && runFailed(run) };
  };

  const labelOf = (t: WorkspaceTab): string =>
    t.kind === 'chat'
      ? 'Chat'
      : t.kind === 'process'
        ? t.name
        : (labels.get(shownPath(t)) ?? t.path);
  const nameOf = (t: WorkspaceTab): string => {
    if (t.kind === 'process') {
      const { running, failed } = runOf(t);
      return `Output of ${t.name}${running ? ', running' : failed ? ', failed' : ''}`;
    }
    return t.kind !== 'diff'
      ? labelOf(t)
      : isGitSource(t.source)
        ? `Changes to ${labelOf(t)}, ${diffSourceText(t.source).toLowerCase()}`
        : `Changes to ${labelOf(t)}`;
  };

  let tablist = $state<HTMLDivElement | null>(null);

  const tabEl = (id: string): HTMLElement | undefined =>
    [...(tablist?.querySelectorAll<HTMLElement>('[data-workspace-tab]') ?? [])].find(
      (x) => x.dataset.workspaceTab === id,
    );

  $effect(() => {
    const a = active;
    void tick().then(() => tabEl(a)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }));
  });

  const activate = (id: string): void => {
    if (id.startsWith('thread:')) {
      const key = id.slice('thread:'.length);
      tabs.openTab(key);
      workspaces.of(key).activate(CHAT_TAB);
      return;
    }
    if (selectedThread) tabs.openTab(workspace.key);
    workspace.activate(id);
  };

  const focusTab = (id: string): void => {
    const key = workspace.key;
    activate(id);
    // Switching conversations remounts this row. Find the new copy by owner.
    void tick().then(() => {
      const current = tabEl(id);
      if (current?.isConnected) return current.focus();
      const buttons = document.querySelectorAll<HTMLElement>('[data-workspace-tab]');
      [...buttons]
        .find(
          (t) =>
            t.dataset.workspaceTab === id &&
            t.closest<HTMLElement>('[data-chat-tab-row]')?.dataset.owner === key,
        )
        ?.focus();
    });
  };

  const close = (id: string): void => {
    if (id.startsWith('thread:')) tabs.close(id.slice('thread:'.length));
    else void workspace.close(id);
  };

  const onKey = (e: KeyboardEvent): void => {
    const id = e.target instanceof HTMLElement ? e.target.dataset.workspaceTab : undefined;
    const ids = [...rowTabs.map((t) => t.id), ...children.map((key) => `thread:${key}`)];
    const i = ids.indexOf(id ?? active);
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && id) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const by = e.key === 'ArrowLeft' ? -1 : 1;
        if (i >= rowTabs.length || i + by < 0 || i + by >= rowTabs.length) return;
        workspace.reorder(id, i + by);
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

  const split = (id: string, edge: Edge): void => {
    workspace.splitTab(id, edge);
    layout.requestFocus();
  };
  const canSplit = (id: string): boolean =>
    groupId !== null && layout.canSplit(id, groupId, 'right');
</script>

<!-- A tab's icon (one place, for every kind of tab). -->
{#snippet tabIcon(t: WorkspaceTab)}
  {#if t.kind === 'chat'}
    <MessageSquareIcon class="size-3.5 shrink-0" aria-hidden="true" />
  {:else if t.kind === 'diff'}
    <GitCompareIcon class="size-3.5 shrink-0" aria-hidden="true" />
  {:else if t.kind === 'process'}
    <span
      class={cn('shrink-0 text-[0.625rem] leading-none', runOf(t).failed && 'text-destructive')}
      aria-hidden="true">▶</span
    >
  {:else}
    <FileTypeIcon path={t.path} />
  {/if}
{/snippet}

{#snippet groupItems(id: string)}
  {@const others = groups.filter((g) => g.id !== groupId)}
  <ContextMenu.Item
    class="py-1 text-xs"
    disabled={!canSplit(id)}
    onSelect={() => split(id, 'right')}
  >
    Split right
    {#if id === active && focused}<ShortcutHint combos={shortcut('group-split').combos} />{/if}
  </ContextMenu.Item>
  <ContextMenu.Item
    class="py-1 text-xs"
    disabled={!canSplit(id)}
    onSelect={() => split(id, 'bottom')}
  >
    Split down
  </ContextMenu.Item>
  {#if others.length > 0}
    <ContextMenu.Sub>
      <ContextMenu.SubTrigger class="py-1 text-xs">Move to group</ContextMenu.SubTrigger>
      <ContextMenu.SubContent class="min-w-32">
        {#each others as g (g.id)}
          <ContextMenu.Item
            class="py-1 text-xs"
            onSelect={() => {
              workspace.moveToGroup(id, g.id);
              layout.requestFocus();
            }}
          >
            Group {groups.indexOf(g) + 1}
          </ContextMenu.Item>
        {/each}
      </ContextMenu.SubContent>
    </ContextMenu.Sub>
  {/if}
{/snippet}

<div
  class={cn('bg-muted/30 flex shrink-0 border-b', isPhone ? 'h-11' : 'h-8')}
  data-chat-tab-row
  data-owner={workspace.key}
  data-group-tabs={groupId ?? undefined}
>
  <div
    bind:this={tablist}
    role="tablist"
    aria-label={grouped && groups.length > 1
      ? `Chat and files, group ${groups.findIndex((g) => g.id === groupId) + 1}`
      : 'Chat and files'}
    tabindex="-1"
    class="scroll-fade flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]"
    use:dragScroll={{ skip: '[data-drag-tab]' }}
    onkeydown={onKey}
  >
    {#each rowTabs as t, i (t.id)}
      {@const isActive = t.id === active}
      {@const selected = isActive && focused}
      {@const shown = isActive && !focused && layout.fits}
      {@const dirty = workspace.dirty(t.id)}
      {@const label = labelOf(t)}
      {@const name = nameOf(t)}
      {@const dragged = drag?.source?.id === t.id}
      <ContextMenu.Root>
        <ContextMenu.Trigger disabled={t.kind === 'chat' && !grouped}>
          {#snippet child({ props })}
            <div
              {...props}
              role="presentation"
              data-drag-tab={grouped ? t.id : undefined}
              class={cn(
                'group relative flex max-w-52 shrink-0 items-center overflow-hidden border-r',
                t.kind === 'chat' ? 'min-w-20' : 'min-w-24',
                selected
                  ? 'bg-background text-foreground after:bg-primary after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                  : shown
                    ? 'bg-background text-foreground after:bg-primary/35 after:absolute after:inset-x-0 after:top-0 after:h-0.5'
                    : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
                dragged && 'opacity-50',
              )}
              onpointerdown={grouped && groupId !== null
                ? (e) => drag?.press(e, { id: t.id, group: groupId, label: name })
                : undefined}
            >
              <button
                type="button"
                role="tab"
                data-workspace-tab={t.id}
                data-shown={shown || undefined}
                aria-selected={isActive}
                aria-controls={panelId}
                aria-label={dirty ? `${name}, unsaved` : name}
                tabindex={isActive ? 0 : -1}
                title={t.kind === 'chat'
                  ? 'The chat'
                  : t.kind === 'diff'
                    ? `${t.path} · ${diffSourceText(t.source).toLowerCase()}`
                    : t.kind === 'process'
                      ? `Output of ${t.name}`
                      : t.path}
                class={cn(
                  'focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pl-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset',
                  t.kind === 'chat' ? 'pr-3' : 'pr-1',
                )}
                onclick={() => activate(t.id)}
                onmousedown={(e) => e.button === 1 && e.preventDefault()}
                onauxclick={(e) => onAux(e, t.id)}
              >
                {@render tabIcon(t)}
                <span
                  class={cn(
                    'min-w-0 truncate',
                    t.kind === 'process' && runOf(t).failed && 'text-destructive',
                  )}>{label}</span
                >
                {#if t.kind === 'process' && runOf(t).running}
                  <span
                    class="size-1.5 shrink-0 rounded-full bg-emerald-500"
                    aria-hidden="true"
                    data-process-running
                  ></span>
                {/if}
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
                    shortcut={selected ? shortcut('tab-close').combos[0] : undefined}
                    tabindex={-1}
                    class={cn(
                      'absolute inset-0 size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                      isActive && !dirty && 'opacity-60',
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
          <!-- The Chat tab can't close: its menu only moves it between groups. -->
          <ContextMenu.Content class="min-w-44">
            {@render groupItems(t.id)}
          </ContextMenu.Content>
        {:else}
          {@const closable = rowTabs.filter((x) => x.kind !== 'chat' && x.id !== t.id)}
          <ContextMenu.Content class="min-w-44">
            <ContextMenu.Item class="py-1 text-xs" onSelect={() => close(t.id)}>
              Close
              {#if selected}<ShortcutHint combos={shortcut('tab-close').combos} />{/if}
            </ContextMenu.Item>
            <ContextMenu.Item
              class="py-1 text-xs"
              disabled={closable.length === 0}
              onSelect={() => void workspace.closeOthers(t.id)}
            >
              Close others
            </ContextMenu.Item>
            <ContextMenu.Item
              class="py-1 text-xs"
              disabled={i >= rowTabs.length - 1}
              onSelect={() => void workspace.closeToRight(t.id)}
            >
              Close to the right
            </ContextMenu.Item>
            {#if grouped}
              <ContextMenu.Separator />
              {@render groupItems(t.id)}
            {/if}
            {#if onOpenLocal && t.kind !== 'process'}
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
    {#each children as key (key)}
      {@const id = `thread:${key}`}
      {@const label = threadLabel(key)}
      {@const selected = active === id}
      <div
        role="presentation"
        class={cn(
          'group relative flex min-w-24 max-w-52 shrink-0 items-center overflow-hidden border-r',
          selected
            ? 'bg-background text-foreground after:bg-primary after:absolute after:inset-x-0 after:top-0 after:h-0.5'
            : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
        )}
      >
        <button
          type="button"
          role="tab"
          data-workspace-tab={id}
          aria-selected={selected}
          aria-controls={panelId}
          aria-label="Thread {label}"
          title={label}
          tabindex={selected ? 0 : -1}
          class="focus-visible:ring-ring/50 flex h-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden pl-3 pr-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
          onclick={() => activate(id)}
          onmousedown={(e) => e.button === 1 && e.preventDefault()}
          onauxclick={(e) => onAux(e, id)}
        >
          <GitBranchIcon class="size-3.5 shrink-0" aria-hidden="true" />
          <span class="min-w-0 truncate">{label}</span>
        </button>
        <IconButton
          label="Close thread {label}"
          shortcut={selected ? shortcut('tab-close').combos[0] : undefined}
          tabindex={-1}
          class={cn(
            'mr-1 size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
            selected && 'opacity-60',
          )}
          onclick={() => close(id)}
          onauxclick={(e) => onAux(e, id)}
        >
          <XIcon class="size-3.5" aria-hidden="true" />
        </IconButton>
      </div>
    {/each}
  </div>
  {#if grouped}
    <div class="flex shrink-0 items-center justify-center px-1">
      <IconButton
        label="Split right"
        shortcut={focused ? shortcut('group-split').combos[0] : undefined}
        disabled={!canSplit(active)}
        class="size-6"
        onclick={() => split(active, 'right')}
      >
        <Columns2Icon class="size-3.5" aria-hidden="true" />
      </IconButton>
    </div>
  {/if}
</div>

<script lang="ts">
  import { FILES_ERRORS, type ChangedFile } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import EyeIcon from '@lucide/svelte/icons/eye';
  import EyeOffIcon from '@lucide/svelte/icons/eye-off';
  import FileIcon from '@lucide/svelte/icons/file';
  import FileSymlinkIcon from '@lucide/svelte/icons/file-symlink';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import FolderIcon from '@lucide/svelte/icons/folder';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import SearchIcon from '@lucide/svelte/icons/search';
  import XIcon from '@lucide/svelte/icons/x';
  import { tick, untrack, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { fullTime } from '#lib/format/time.js';
  import { matchRows, type TreeRow } from '#lib/files/browser.svelte.js';
  import { fileProblemText } from '#lib/files/messages.js';
  import { baseName, parentOf } from '#lib/files/paths.js';
  import { notSupportedText } from '#lib/service/client.js';
  import { shortcut } from '#lib/shortcuts.js';
  import type { ChatState } from '#lib/state/chats.svelte.js';
  import { useApp, useScope } from '#lib/state/context.js';
  import type { NewTab, Workspace } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * The Files panel beside a chat (files in a chat, spec "Files panel"), in
   * the Activity panel's place: what the chat changed at the top (its own
   * edits, and since it started when its folder is a git repo), then its
   * folder as a tree, a folder listed as it opens. Ignored entries hide
   * unless Show hidden. The filter finds files by name across the folder.
   * The tree is one tab stop: arrows move, Right/Left open and close a
   * folder, Enter opens. On the phone it is a full-screen sheet.
   */
  let {
    workspace,
    chat,
    cwd,
    supported,
    away,
    machineName,
    overlay = false,
    sheet = false,
    element = $bindable(null),
    onOpen,
    onClose,
  }: {
    workspace: Workspace;
    chat: ChatState;
    /** The chat's folder (for the filter's search). */
    cwd: string;
    /** The chat's machine has the files methods. */
    supported: boolean;
    /** The chat's machine is away: nothing to list. */
    away: boolean;
    machineName: string;
    /** A drawer over the chat (narrow panes); Esc closes it. */
    overlay?: boolean;
    /** The phone: a sheet over the whole chat (Back closes it). */
    sheet?: boolean;
    element?: HTMLElement | null;
    /** Opens a file or diff tab. */
    onOpen: (tab: NewTab) => void;
    onClose: () => void;
  } = $props();

  const { settings } = useApp();
  const { interaction } = useScope();

  const files = $derived(workspace.files);
  const live = $derived(supported && !away);

  $effect(() => {
    if (live) untrack(() => files.start());
  });

  // A turn ended: Claude may have changed files, so the lists catch up.
  let lastStatus: string | undefined;
  $effect(() => {
    const status = chat.status;
    const was = lastStatus;
    lastStatus = status;
    if (was === 'working' && status !== 'working' && live) untrack(() => void files.refresh());
  });

  // ── filter ──────────────────────────────────────────────────────────────

  /** Results of `files.suggest` for the filter, as tree rows. */
  let matches = $state.raw<TreeRow[] | null>(null);
  let filterProblem = $state<string | null>(null);
  let filterGen = 0;
  const FILTER_LIMIT = 200;

  $effect(() => {
    const q = files.filter.trim();
    const gen = ++filterGen;
    if (q === '' || !live) {
      matches = null;
      filterProblem = null;
      return;
    }
    const timer = setTimeout(() => {
      interaction
        .suggestFiles(cwd, q, FILTER_LIMIT)
        .then((list) => {
          if (gen !== filterGen) return;
          matches = matchRows(list);
          filterProblem = null;
        })
        .catch((err: unknown) => {
          if (gen !== filterGen) return;
          matches = [];
          filterProblem = err instanceof Error ? err.message : String(err);
        });
    }, 120);
    return () => clearTimeout(timer);
  });

  const filtering = $derived(files.filter.trim() !== '');
  const rows = $derived(
    filtering ? (matches ?? []) : live ? files.rows(settings.showHiddenFiles) : [],
  );
  const entries = $derived(
    rows.filter((r): r is Extract<TreeRow, { type: 'entry' }> => r.type === 'entry'),
  );

  // ── the tree's keyboard ─────────────────────────────────────────────────

  let tree = $state<HTMLElement | null>(null);
  /** The row that takes Tab into the tree. */
  const stop = $derived(
    entries.some((e) => e.path === files.cursor) ? files.cursor : (entries[0]?.path ?? null),
  );

  const activePath = $derived.by(() => {
    const t = workspace.tabs.find((x) => x.id === workspace.active);
    return t && t.kind !== 'chat' ? t.path : null;
  });

  const focusRow = async (path: string): Promise<void> => {
    files.cursor = path;
    await tick();
    const el = [...(tree?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find(
      (x) => x.dataset.path === path,
    );
    el?.focus();
    el?.scrollIntoView?.({ block: 'nearest' });
  };

  const openFile = (path: string): void => onOpen({ kind: 'file', path });

  /** Enter or a click: a file opens; a folder opens or closes; a link is tried as a folder first. */
  const activate = async (r: Extract<TreeRow, { type: 'entry' }>): Promise<void> => {
    files.cursor = r.path;
    if (r.kind === 'file') return openFile(r.path);
    if (filtering) return;
    if (r.kind === 'folder') return files.toggle(r.path);
    if (r.expanded) return files.collapse(r.path);
    const before = files.folders.get(r.path);
    if (!before || before.status === 'error') await files.list(r.path);
    const after = files.folders.get(r.path);
    if (after?.status === 'error' && after.problem.code === FILES_ERRORS.notAFolder) {
      files.folders.delete(r.path);
      openFile(r.path);
    } else {
      files.expanded.add(r.path);
    }
  };

  const onTreeKey = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const i = entries.findIndex((x) => x.path === stop);
    const r = entries[i];
    if (!r) return;
    const go = (j: number): void => {
      const to = entries[Math.max(0, Math.min(entries.length - 1, j))];
      if (to) void focusRow(to.path);
    };
    switch (e.key) {
      case 'ArrowDown':
        go(i + 1);
        break;
      case 'ArrowUp':
        go(i - 1);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(entries.length - 1);
        break;
      case 'ArrowRight':
        if (r.kind === 'file') return;
        if (!r.expanded && !filtering) void activate(r);
        else if (entries[i + 1]?.parent === r.path) go(i + 1);
        break;
      case 'ArrowLeft':
        if (r.expanded && !filtering) files.collapse(r.path);
        else if (r.parent !== '') void focusRow(r.parent);
        break;
      case 'Enter':
      case ' ':
        void activate(r);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const onFilterKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown' && entries[0]) {
      e.preventDefault();
      void focusRow(stop ?? entries[0].path);
    } else if (e.key === 'Escape' && files.filter !== '') {
      e.preventDefault();
      e.stopPropagation();
      files.filter = '';
    }
  };

  // ── changed ─────────────────────────────────────────────────────────────

  /** Long lists show this many until "Show all". */
  const SHORT_LIST = 8;
  const collapsed = new SvelteSet<string>();
  const showAll = new SvelteSet<string>();
  const flip = (set: SvelteSet<string>, key: string): void => {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  };

  const recentFirst = (list: ChangedFile[]): ChangedFile[] => [...list].sort((a, b) => b.at - a.at);
  const edited = $derived(recentFirst(files.changes?.edited ?? []));
  const sinceStart = $derived(files.changes?.sinceStart ?? null);
  const sinceFiles = $derived(recentFirst(sinceStart?.files ?? []));

  const MARKS = {
    modified: { letter: 'M', label: 'Edited', tone: 'text-amber-700 dark:text-amber-300' },
    added: { letter: 'A', label: 'New', tone: 'text-success-700 dark:text-success-400' },
    deleted: { letter: 'D', label: 'Deleted', tone: 'text-destructive' },
  } as const;

  const dateText = (ms: number): string =>
    new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

  const sectionHeading =
    'text-muted-foreground flex w-full items-center gap-1 px-2 pt-2 pb-0.5 text-left text-[0.6875rem] font-semibold tracking-wide uppercase';
  const barButton =
    'bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2 text-xs';
</script>

{#snippet changedList(key: string, list: ChangedFile[], source: 'edited' | 'sinceStart')}
  {@const shown = showAll.has(key) ? list : list.slice(0, SHORT_LIST)}
  <ul aria-labelledby="files-{key}-{chat.sessionId}" class="pb-1">
    {#each shown as f (f.path)}
      {@const mark = MARKS[f.change]}
      {@const folder = parentOf(f.path)}
      <li class="group flex items-center pr-1.5">
        <button
          type="button"
          class={cn(
            'hover:bg-accent/60 focus-visible:bg-accent/60 flex min-w-0 flex-1 items-center gap-1.5 rounded py-0.5 pr-1 pl-3 text-left text-xs leading-5 outline-none',
            activePath === f.path && 'bg-accent/40',
          )}
          title="{f.path} · {mark.label}"
          aria-label="Changes to {f.path}, {mark.label.toLowerCase()}"
          onclick={() => onOpen({ kind: 'diff', path: f.path, source })}
        >
          <span
            class={cn(
              'w-3 shrink-0 text-center font-mono text-[0.6875rem] font-semibold',
              mark.tone,
            )}
            aria-hidden="true">{mark.letter}</span
          >
          <span class={cn('shrink-0', f.change === 'deleted' && 'line-through opacity-70')}
            >{baseName(f.path)}</span
          >
          {#if folder}
            <span class="text-muted-foreground min-w-0 truncate text-[0.6875rem]">{folder}</span>
          {/if}
        </button>
        {#if f.change !== 'deleted'}
          <IconButton
            label="Open {baseName(f.path)}"
            side="left"
            class="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
            onclick={() => openFile(f.path)}
          >
            <FileTextIcon />
          </IconButton>
        {/if}
      </li>
    {/each}
  </ul>
  {#if list.length > SHORT_LIST}
    <button
      type="button"
      class="text-primary px-3 pb-1 text-xs hover:underline"
      aria-expanded={showAll.has(key)}
      onclick={() => flip(showAll, key)}
      >{showAll.has(key) ? 'Show less' : `Show all ${list.length}`}</button
    >
  {/if}
{/snippet}

{#snippet section(
  key: string,
  title: string,
  count: number,
  body: Snippet,
  sub?: { text: string; title: string },
)}
  {@const open = !collapsed.has(key)}
  <h3 class="m-0">
    <button
      type="button"
      class={sectionHeading}
      id="files-{key}-{chat.sessionId}"
      aria-expanded={open}
      onclick={() => flip(collapsed, key)}
    >
      <ChevronRightIcon
        class={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')}
        aria-hidden="true"
      />
      <span class="truncate">{title}</span>
      <span class="font-normal tabular-nums">{count}</span>
    </button>
  </h3>
  {#if open}
    {#if sub}
      <p class="text-muted-foreground truncate px-3 pb-0.5 text-[0.6875rem]" title={sub.title}>
        {sub.text}
      </p>
    {/if}
    {@render body()}
  {/if}
{/snippet}

{#snippet rowIcon(r: Extract<TreeRow, { type: 'entry' }>)}
  {#if r.kind === 'folder'}
    {#if r.expanded}
      <FolderOpenIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
    {:else}
      <FolderIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
    {/if}
  {:else if r.kind === 'symlink'}
    <FileSymlinkIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
  {:else}
    <FileIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
  {/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  bind:this={element}
  aria-label="Files"
  role={sheet ? 'dialog' : undefined}
  data-state={sheet ? 'open' : undefined}
  data-overlay={overlay || undefined}
  data-files-panel
  class={cn(
    'flex min-h-0 flex-col',
    sheet
      ? 'bg-background absolute inset-0 z-30'
      : overlay
        ? 'bg-background absolute inset-y-0 right-0 z-30 w-[min(18rem,90%)] border-l shadow-lg'
        : 'bg-muted/20 w-[min(18rem,40%)] shrink-0 border-l',
  )}
  onkeydown={(e) => {
    if ((overlay || sheet) && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }}
>
  <div class="flex h-8 shrink-0 items-center gap-0.5 border-b pr-1.5 pl-3">
    <h2 class="mr-auto shrink-0 text-xs font-semibold">Files</h2>
    {#if live}
      <IconButton
        label={settings.showHiddenFiles ? 'Hide ignored files' : 'Show hidden files'}
        pressed={settings.showHiddenFiles}
        onclick={() => settings.setShowHiddenFiles(!settings.showHiddenFiles)}
      >
        {#if settings.showHiddenFiles}<EyeIcon />{:else}<EyeOffIcon />{/if}
      </IconButton>
      <IconButton label="Refresh files" onclick={() => void files.refresh()}>
        <RefreshCwIcon />
      </IconButton>
    {/if}
    <IconButton
      label="Hide files"
      shortcut={sheet ? undefined : shortcut('files-toggle').combos[0]}
      side="left"
      onclick={onClose}
    >
      <XIcon />
    </IconButton>
  </div>

  {#if !supported}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {notSupportedText(machineName)}
    </p>
  {:else if away}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {machineName} isn't connected.
    </p>
  {:else if files.rootProblem}
    <div class="space-y-2 px-3 py-4 text-xs">
      <p class="text-muted-foreground" role="alert">
        {fileProblemText(files.rootProblem, machineName)}
      </p>
      <button type="button" class={barButton} onclick={() => void files.refresh()}>Try again</button
      >
    </div>
  {:else}
    <div class="shrink-0 px-2 pt-2 pb-1">
      <label class="relative block">
        <span class="sr-only">Filter files by name</span>
        <SearchIcon
          class="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          aria-hidden="true"
        />
        <input
          type="search"
          placeholder="Filter"
          bind:value={files.filter}
          onkeydown={onFilterKey}
          class="border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-7 w-full rounded-md border bg-transparent pr-2 pl-7 text-xs outline-none focus-visible:ring-2"
        />
      </label>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto pb-2">
      {#if !filtering}
        {#if files.changesStatus === 'error' && files.changesProblem}
          <p class="text-muted-foreground px-3 py-1 text-xs" role="status">
            Changes: {fileProblemText(files.changesProblem, machineName)}
          </p>
        {:else if files.changes}
          {#snippet editedBody()}
            {#if edited.length === 0}
              <p class="text-muted-foreground px-3 pb-1 text-xs">No edits yet.</p>
            {:else}
              {@render changedList('edited', edited, 'edited')}
            {/if}
          {/snippet}
          {@render section('edited', 'Edited in this chat', edited.length, editedBody)}
          {#if sinceStart}
            {#snippet sinceBody()}
              {#if sinceFiles.length === 0}
                <p class="text-muted-foreground px-3 pb-1 text-xs">No changes since then.</p>
              {:else}
                {@render changedList('since', sinceFiles, 'sinceStart')}
              {/if}
            {/snippet}
            {@render section('since', 'Since this chat started', sinceFiles.length, sinceBody, {
              text: `Since ${dateText(sinceStart.since)} · ${sinceStart.commit.slice(0, 7)}`,
              title: `Compared with commit ${sinceStart.commit}, checked out on ${fullTime(sinceStart.since)}`,
            })}
          {/if}
        {/if}
        <h3 class={cn(sectionHeading, 'pt-3')} id="files-tree-{chat.sessionId}">
          <span class="truncate normal-case" title={cwd}>{baseName(cwd) || 'Folder'}</span>
        </h3>
      {:else if filterProblem}
        <p class="text-muted-foreground px-3 py-1 text-xs" role="alert">{filterProblem}</p>
      {:else if matches === null}
        <p class="text-muted-foreground px-3 py-1 text-xs" role="status">Searching…</p>
      {:else if matches.length === 0}
        <p class="text-muted-foreground px-3 py-1 text-xs" role="status">No files match.</p>
      {/if}

      {#if rows.length > 0}
        <ul
          bind:this={tree}
          role="tree"
          aria-labelledby={filtering ? undefined : `files-tree-${chat.sessionId}`}
          aria-label={filtering ? 'Matching files' : undefined}
          class="outline-none"
          onkeydown={onTreeKey}
        >
          {#each rows as r (r.type === 'entry' ? r.path : r.key)}
            {#if r.type === 'entry'}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <li
                role="treeitem"
                aria-level={r.depth + 1}
                aria-expanded={r.kind === 'file' ? undefined : r.expanded}
                aria-selected={activePath === r.path}
                tabindex={r.path === stop ? 0 : -1}
                data-path={r.path}
                title={r.path}
                class={cn(
                  'hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:ring-ring/50 flex h-6 cursor-default items-center gap-1 rounded-sm pr-2 text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-inset',
                  activePath === r.path && 'bg-accent text-accent-foreground',
                  r.ignored && 'opacity-60',
                )}
                style:padding-left="{0.25 + r.depth * 0.875}rem"
                onclick={() => void activate(r)}
              >
                <span class="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                  {#if r.kind !== 'file'}
                    <ChevronRightIcon
                      class={cn(
                        'text-muted-foreground size-3 transition-transform',
                        r.expanded && 'rotate-90',
                      )}
                    />
                  {/if}
                </span>
                {@render rowIcon(r)}
                <span class="min-w-0 truncate">{r.name}</span>
              </li>
            {:else}
              <li
                role="treeitem"
                aria-level={r.depth + 1}
                aria-disabled="true"
                aria-selected="false"
                class={cn(
                  'flex min-h-6 items-center py-0.5 pr-2 text-xs',
                  r.problem ? 'text-destructive' : 'text-muted-foreground',
                )}
                style:padding-left="{1.25 + r.depth * 0.875}rem"
              >
                {r.text}
              </li>
            {/if}
          {/each}
        </ul>
      {:else if !filtering && files.rootReady}
        <p class="text-muted-foreground px-3 py-1 text-xs">This folder is empty.</p>
      {/if}
    </div>
  {/if}
</section>

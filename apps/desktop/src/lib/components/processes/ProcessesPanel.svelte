<script lang="ts">
  import {
    PROCESS_CONFIG_FILES,
    PROCESS_ERRORS,
    SHELL_DEFAULT_SIZE,
    type EntryRef,
    type ProcessEntry,
    type ProcessList,
    type SavedCommand,
    type ScriptEntry,
  } from '@threadgarden/protocol';
  import PencilIcon from '@lucide/svelte/icons/pencil';
  import PlayIcon from '@lucide/svelte/icons/play';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
  import SearchIcon from '@lucide/svelte/icons/search';
  import SquareIcon from '@lucide/svelte/icons/square';
  import Trash2Icon from '@lucide/svelte/icons/trash-2';
  import XIcon from '@lucide/svelte/icons/x';
  import { untrack } from 'svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { relativeTime } from '#lib/format/time.js';
  import { isCodexChat } from '#lib/runtime.js';
  import { RequestError } from '#lib/service/client.js';
  import { shortcut } from '#lib/shortcuts.js';
  import { useApp } from '#lib/state/context.js';
  import { processesUnsupportedText, runFailed } from '#lib/state/processes.svelte.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import type { ProcessTabSpec } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';
  import SavedCommandForm from './SavedCommandForm.svelte';

  /**
   * The Processes panel beside a chat (spec "The Processes panel"), in the
   * other side panels' place: what runs in the chat's folder or below it,
   * what has finished there (until dismissed or run again), then the saved commands with "Add command", then each config file's
   * scripts, one to a line (last: a package.json may have dozens). Clicking a run, or ▶, opens its output tab. It lists
   * again when it opens, when the machine's list changes (`listVersion`) and
   * when a config file changes on disk (watched while it shows).
   */
  let {
    scope,
    sessionId,
    machineName,
    away,
    supported,
    overlay = false,
    sheet = false,
    element = $bindable(null),
    onOpenRun,
    onClose,
  }: {
    scope: MachineScope;
    sessionId: string;
    machineName: string;
    /** The chat's machine is away: nothing to list. */
    away: boolean;
    /** The chat's machine has the `processes` capability. */
    supported: boolean;
    /** A drawer over the chat (narrow panes); Esc closes it. */
    overlay?: boolean;
    /** The phone: a sheet over the whole chat. */
    sheet?: boolean;
    element?: HTMLElement | null;
    /** Opens (or shows) a process's output tab. */
    onOpenRun: (tab: ProcessTabSpec) => void;
    onClose: () => void;
  } = $props();

  type Run = ProcessList['runs'][number];

  const { workspaces } = useApp();
  const processes = $derived(scope.processes);
  const live = $derived(supported && !away);

  let list = $state.raw<ProcessList | null>(null);
  let listProblem = $state<string | null>(null);
  let problem = $state<string | null>(null);
  /** The saved command being edited (its id), or 'new' for "Add command". */
  let editing = $state<string | null>(null);
  let filter = $state('');
  let now = $state(Date.now());
  let generation = 0;
  let changingAccess = $state(false);
  // A grant belongs to the folder on this machine. Never show it for a
  // previous chat while waiting for the next processes.list.
  $effect(() => {
    void sessionId;
    void processes;
    void live;
    generation++;
    list = null;
    listProblem = null;
    problem = null;
    changingAccess = false;
  });

  const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  const relist = async (): Promise<void> => {
    const gen = ++generation;
    try {
      const l = await processes.list(sessionId);
      if (gen !== generation) return;
      list = l;
      listProblem = null;
    } catch (err) {
      if (gen === generation) listProblem = message(err);
    }
  };

  // Shown, and each time the machine's list changes: listed again.
  $effect(() => {
    if (!live) return;
    void processes.listVersion;
    void sessionId;
    untrack(() => void relist());
  });

  // The config files are watched while it shows: one changing lists again, once its notices settle.
  $effect(() => {
    if (!live) return;
    const w = workspaces.of(`${scope.machineId}/${sessionId}`);
    let settle: ReturnType<typeof setTimeout> | undefined;
    const off = untrack(() =>
      w.watchProcessFiles(PROCESS_CONFIG_FILES, () => {
        clearTimeout(settle);
        settle = setTimeout(() => void relist(), 150);
      }),
    );
    return () => {
      clearTimeout(settle);
      off();
    };
  });

  $effect(() => {
    const tick = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(tick);
  });

  const sameEntry = (a: EntryRef, b: EntryRef): boolean =>
    a.kind === 'script'
      ? b.kind === 'script' && a.file === b.file && a.name === b.name
      : b.kind === 'saved' && a.id === b.id;

  const refOf = (e: ProcessEntry): EntryRef =>
    e.kind === 'script'
      ? { kind: 'script', file: e.file, name: e.name }
      : { kind: 'saved', id: e.id };

  /** The runs under the chat's folder, each as the machine knows it now (the list's may be older). */
  const runs = $derived<Run[]>(
    (list?.runs ?? []).map((r) => {
      const known = processes.runs.find((x) => x.runId === r.runId);
      return known ? { ...known, folder: r.folder } : r;
    }),
  );

  /** Whether an entry runs now in the chat's own folder. */
  const isRunning = (e: ProcessEntry): boolean =>
    runs.some((r) => r.folder === '' && r.state !== 'ended' && sameEntry(r.entry, refOf(e)));

  const words = $derived(filter.toLowerCase().split(/\s+/).filter(Boolean));
  /** The filter's every word is somewhere in `text`. */
  const matches = (text: string): boolean => {
    const t = text.toLowerCase();
    return words.every((w) => t.includes(w));
  };

  const running = $derived(runs.filter((r) => r.state !== 'ended' && matches(r.name)));
  const finished = $derived(runs.filter((r) => r.state === 'ended' && matches(r.name)));
  /** Each config file's scripts but those running here (they show under Running), by file. */
  const files = $derived.by(() => {
    const by = new Map<string, ScriptEntry[]>();
    for (const e of list?.entries ?? []) {
      if (e.kind !== 'script' || isRunning(e) || !matches(e.name)) continue;
      const have = by.get(e.file);
      if (have) have.push(e);
      else by.set(e.file, [e]);
    }
    return [...by];
  });
  const saved = $derived(
    (list?.entries ?? []).filter(
      (e): e is SavedCommand =>
        // One being edited stays, whatever the filter: its form holds what was typed.
        e.kind === 'saved' && (e.id === editing || matches(`${e.name} ${e.command}`)),
    ),
  );
  const filtering = $derived(words.length > 0);
  const nothing = $derived(
    filtering && running.length + finished.length + files.length + saved.length === 0,
  );

  const onFilterKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || filter === '') return;
    // Only the filter goes, not the drawer around it.
    e.preventDefault();
    filter = '';
  };

  const tabOf = (r: Run): ProcessTabSpec => ({
    kind: 'process',
    key: r.key,
    name: r.name,
    folder: r.folder,
    entry: r.entry,
  });

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    problem = null;
    try {
      await fn();
    } catch (err) {
      problem = message(err);
    }
  };

  const toggleAccess = async (): Promise<void> => {
    if (changingAccess || list?.agentAccess === undefined) return;
    const owner = processes;
    const id = sessionId;
    changingAccess = true;
    problem = null;
    try {
      await owner.setAgentAccess(id, !list.agentAccess);
      if (id === sessionId && owner === processes) await relist();
    } catch (error) {
      if (id === sessionId && owner === processes) problem = message(error);
    } finally {
      if (id === sessionId && owner === processes) changingAccess = false;
    }
  };

  /** Starts an entry in `folder` and opens its tab; one running there already just shows. */
  const start = (folder: string, entry: EntryRef): void => {
    const running = runs.find(
      (r) => r.folder === folder && sameEntry(r.entry, entry) && r.state !== 'ended',
    );
    if (running) {
      onOpenRun(tabOf(running));
      return;
    }
    void act(async () => {
      const run = await processes.start(sessionId, folder, entry, SHELL_DEFAULT_SIZE);
      onOpenRun(tabOf({ ...run, folder }));
    });
  };

  const save = async (c: { name: string; command: string }): Promise<string | null> => {
    const id = editing !== null && editing !== 'new' ? editing : undefined;
    try {
      await processes.saveCommand(sessionId, { ...(id === undefined ? {} : { id }), ...c });
    } catch (err) {
      if (err instanceof RequestError && err.code === PROCESS_ERRORS.nameTaken) {
        return `${c.name} is already a command here.`;
      }
      return message(err);
    }
    editing = null;
    void relist();
    return null;
  };

  const remove = (c: SavedCommand): void => {
    void act(async () => {
      await processes.deleteCommand(sessionId, c.id);
      await relist();
    });
  };

  /** How long ago, for a finished run: "just now", "2m ago". */
  const ago = (at: number | undefined): string => {
    const t = at === undefined ? '' : relativeTime(at, now);
    return t === '' ? '' : t === 'now' ? 'just now' : `${t} ago`;
  };

  /** A running run's uptime: "40s", "12m", "3h". */
  const uptime = (startedAt: number): string =>
    now - startedAt < 60_000
      ? `${Math.max(0, Math.floor((now - startedAt) / 1000))}s`
      : relativeTime(startedAt, now);

  /** A run's line after its name. */
  const detail = (r: Run): string => {
    if (r.state === 'running') {
      // The command last: it's what a narrow panel cuts off.
      return [r.port === undefined ? '' : `:${r.port}`, uptime(r.startedAt), r.command]
        .filter(Boolean)
        .join(' · ');
    }
    if (r.state === 'stopping') return `stopping… · ${r.command}`;
    if (r.endReason === 'restart') return 'Stopped by restart';
    const what =
      r.endReason === 'stopped'
        ? 'stopped'
        : r.exitCode === null || r.exitCode === undefined
          ? 'exited'
          : `exited ${r.exitCode}`;
    return [what, ago(r.endedAt)].filter(Boolean).join(' · ');
  };

  const sectionHeading =
    'text-muted-foreground px-3 pt-3 pb-1 text-[0.6875rem] font-semibold tracking-wide uppercase';
  /** Every row's button: its icon's column and its name's line up down the whole panel. */
  const row =
    'group/row hover:bg-muted flex w-full min-w-0 items-center gap-2 rounded px-1 py-1 text-left text-xs';
  const rowIcon =
    'text-muted-foreground group-hover/row:text-foreground size-3 shrink-0 transition-colors';
</script>

<!-- A run's dot, as wide as the rows' icons. -->
{#snippet dot(on: boolean)}
  <span class="flex size-3 shrink-0 items-center justify-center" aria-hidden="true">
    <span
      class={cn(
        'size-2 rounded-full',
        on ? 'bg-green-600 dark:bg-green-400' : 'border-muted-foreground border',
      )}
    ></span>
  </span>
{/snippet}

{#snippet runList(title: string, shown: Run[])}
  {#if shown.length > 0}
    <h3 class={sectionHeading}>{title}</h3>
    <ul aria-label={title}>
      {#each shown as r (r.runId)}
        {@const failed = runFailed(r)}
        {@const ended = r.state === 'ended'}
        <li class="flex items-center gap-0.5 pr-1.5 pl-2">
          <button
            type="button"
            class={cn(row, 'flex-1')}
            title="Show the output of {r.name}"
            onclick={() => onOpenRun(tabOf(r))}
          >
            {#if failed}
              <XIcon class="text-destructive size-3 shrink-0" aria-hidden="true" />
            {:else}
              {@render dot(!ended)}
            {/if}
            <span class="flex min-w-0 flex-1 flex-col">
              <span class={cn('truncate font-medium', failed && 'text-destructive')}>{r.name}</span>
              <span
                class={cn(
                  'truncate text-[0.6875rem]',
                  failed ? 'text-destructive' : 'text-muted-foreground',
                )}>{[r.folder, detail(r)].filter(Boolean).join(' · ')}</span
              >
            </span>
          </button>
          {#if ended}
            <IconButton label="Start {r.name} again" onclick={() => start(r.folder, r.entry)}>
              <PlayIcon />
            </IconButton>
            <IconButton
              label="Dismiss {r.name}"
              side="left"
              onclick={() => void act(() => processes.dismiss(r.runId))}
            >
              <XIcon />
            </IconButton>
          {:else}
            <IconButton
              label="Restart {r.name}"
              onclick={() => void act(() => processes.restart(r.runId, SHELL_DEFAULT_SIZE))}
            >
              <RotateCwIcon />
            </IconButton>
            <IconButton
              label="Stop {r.name}"
              side="left"
              disabled={r.state === 'stopping'}
              onclick={() => void act(() => processes.stop(r.runId))}
            >
              <SquareIcon />
            </IconButton>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  bind:this={element}
  aria-label="Processes"
  role={sheet ? 'dialog' : undefined}
  data-state={sheet ? 'open' : undefined}
  data-overlay={overlay || undefined}
  data-processes-panel
  class={cn(
    'flex min-h-0 flex-col',
    sheet
      ? 'bg-background absolute inset-0 z-30'
      : overlay
        ? 'bg-background absolute inset-y-0 right-0 z-30 w-[var(--side-panel-w,min(18rem,90%))] border-l shadow-lg'
        : 'bg-muted/20 w-[var(--side-panel-w,min(18rem,40%))] shrink-0 border-l',
  )}
  onkeydown={(e) => {
    if ((overlay || sheet) && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }}
>
  <div class="flex h-8 shrink-0 items-center gap-0.5 border-b pr-1.5 pl-3">
    <h2 class="mr-auto shrink-0 text-xs font-semibold">Processes</h2>
    {#if live}
      <IconButton label="Refresh processes" onclick={() => void relist()}>
        <RefreshCwIcon />
      </IconButton>
    {/if}
    <IconButton
      label="Hide processes"
      shortcut={sheet ? undefined : shortcut('processes-toggle').combos[0]}
      side="left"
      onclick={onClose}
    >
      <XIcon />
    </IconButton>
  </div>

  {#if away}
    <!-- First: an away machine's capabilities may not be known yet (no hello). -->
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">{machineName} is off.</p>
  {:else if !supported}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {processesUnsupportedText(machineName)}
    </p>
  {:else if !list}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {listProblem ?? 'Loading…'}
    </p>
  {:else}
    {#if problem}
      <div
        class="bg-destructive/10 text-destructive flex shrink-0 items-start gap-1 px-3 py-1.5 text-xs"
        role="alert"
      >
        <p class="min-w-0 flex-1">{problem}</p>
        <button
          type="button"
          class="text-muted-foreground hover:text-foreground shrink-0"
          aria-label="Dismiss"
          onclick={() => (problem = null)}
        >
          <XIcon class="size-3.5" aria-hidden="true" />
        </button>
      </div>
    {/if}
    {#if listProblem}
      <p class="text-muted-foreground shrink-0 px-3 py-1 text-xs" role="status">{listProblem}</p>
    {/if}
    {#if list.agentAccess !== undefined}
      <div class="shrink-0 border-b px-3 py-2">
        <button
          type="button"
          role="switch"
          aria-checked={list.agentAccess}
          aria-describedby="agent-process-help-{sessionId}"
          disabled={changingAccess || !!listProblem}
          class="focus-visible:ring-ring/50 flex w-full items-center justify-between gap-2 rounded text-left text-xs font-medium outline-none focus-visible:ring-2 disabled:opacity-50"
          onclick={() => void toggleAccess()}
        >
          Agent requests
          <span
            aria-hidden="true"
            class={cn(
              'inline-flex h-4 w-7 shrink-0 rounded-full p-0.5 transition-colors',
              list.agentAccess ? 'bg-primary' : 'bg-muted-foreground/50',
            )}
          >
            <span
              class={cn(
                'bg-background size-3 rounded-full shadow-xs transition-transform',
                list.agentAccess && 'translate-x-3',
              )}
            ></span>
          </span>
        </button>
        <p
          id="agent-process-help-{sessionId}"
          class="text-muted-foreground mt-1 text-[0.6875rem] leading-normal"
        >
          Let agents in this folder ask to run, restart or stop processes and read recent output.
          You approve each request.
          {#if list.agentAccess && isCodexChat(sessionId)}
            Process changes require write access. Older Codex chats may need a new thread.
          {/if}
        </p>
      </div>
    {/if}
    {#if list.entries.length + runs.length > 0}
      <label class="relative mx-2 mt-2 block shrink-0">
        <span class="sr-only">Filter processes by name</span>
        <SearchIcon
          class="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          aria-hidden="true"
        />
        <input
          type="search"
          placeholder="Filter"
          bind:value={filter}
          onkeydown={onFilterKey}
          spellcheck="false"
          autocomplete="off"
          class="border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-7 w-full rounded-md border bg-transparent pr-2 pl-7 text-xs outline-none focus-visible:ring-2"
        />
      </label>
    {/if}
    <div class="min-h-0 flex-1 overflow-y-auto pb-2">
      {#if nothing && editing !== 'new'}
        <p class="text-muted-foreground px-3 py-2 text-xs" role="status">No processes match.</p>
      {/if}
      {@render runList('Running', running)}
      {@render runList('Finished', finished)}

      {#if !filtering || saved.length > 0 || editing === 'new'}
        <h3 class={sectionHeading}>Saved</h3>
        <ul aria-label="Saved">
          {#each saved as c (c.id)}
            {@const on = isRunning(c)}
            <li>
              {#if editing === c.id}
                <SavedCommandForm
                  initial={{ name: c.name, command: c.command }}
                  onSave={save}
                  onCancel={() => (editing = null)}
                />
              {:else}
                <div class="flex items-center gap-0.5 pr-1.5 pl-2">
                  <button
                    type="button"
                    class={cn(row, 'flex-1')}
                    aria-label={on ? `${c.name} is running: show output` : `Run ${c.name}`}
                    title={c.command}
                    onclick={() => start('', refOf(c))}
                  >
                    {#if on}
                      {@render dot(true)}
                    {:else}
                      <PlayIcon class={rowIcon} aria-hidden="true" />
                    {/if}
                    <span class="max-w-[60%] shrink-0 truncate">{c.name}</span>
                    <span class="text-muted-foreground min-w-0 truncate font-mono text-[0.6875rem]"
                      >{c.command}</span
                    >
                  </button>
                  <IconButton label="Edit {c.name}" onclick={() => (editing = c.id)}>
                    <PencilIcon />
                  </IconButton>
                  <IconButton label="Delete {c.name}" side="left" onclick={() => remove(c)}>
                    <Trash2Icon />
                  </IconButton>
                </div>
              {/if}
            </li>
          {/each}
        </ul>
        {#if editing === 'new'}
          <SavedCommandForm onSave={save} onCancel={() => (editing = null)} />
        {:else if !filtering}
          <div class="px-2">
            <button
              type="button"
              class={cn(row, 'text-muted-foreground hover:text-foreground')}
              onclick={() => (editing = 'new')}
            >
              <PlusIcon class="size-3 shrink-0" aria-hidden="true" />
              Add command
            </button>
          </div>
        {/if}
      {/if}

      {#each files as [file, entries] (file)}
        <h3 class={sectionHeading}>{file}</h3>
        <ul aria-label={file} class="px-2">
          {#each entries as e (e.name)}
            <li>
              <button
                type="button"
                class={row}
                aria-label="Run {e.name}"
                title={e.command}
                onclick={() => start('', refOf(e))}
              >
                <PlayIcon class={rowIcon} aria-hidden="true" />
                <span class="truncate">{e.name}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/each}

      {#each list.notes as n (n.file)}
        <p class="text-muted-foreground px-3 pt-2 text-xs">{n.message}</p>
      {/each}
    </div>
  {/if}
</section>

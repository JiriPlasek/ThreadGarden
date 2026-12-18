<script lang="ts" module>
  import type { ProcessRun } from '@threadgarden/protocol';

  /** A run whose output shows in a dialog: no chat of its folder to show it in. */
  export type ShownRun = { machineId: string; run: ProcessRun };
</script>

<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { SHELL_DEFAULT_SIZE } from '@threadgarden/protocol';
  import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
  import SquareIcon from '@lucide/svelte/icons/square';
  import XIcon from '@lucide/svelte/icons/x';
  import { onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { relativeTime } from '#lib/format/time.js';
  import { isPhone } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { machineAway } from '#lib/state/machines.svelte.js';
  import { runFailed } from '#lib/state/processes.svelte.js';
  import { chatKey } from '#lib/state/refs.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import { cn } from '#lib/utils.js';
  import { folderIn, placeOfRun, projectOfRun } from './run-chat';

  /**
   * Every process of the connected machines (the bottom strip's popover, the
   * phone's sheet): name, project, machine (with several), uptime or how it
   * ended, port; ⟳ and ■ for a running one, ✕ for a finished one. A row
   * opens the newest chat whose folder holds the run's, its output tab in
   * front (`onOpened` then); with no such chat, `onShowOutput` shows it.
   * The project is the one of the run's chats (`placeOfRun`): a worktree's
   * is its repository's, though no project folder holds it.
   */
  let {
    onOpened,
    onShowOutput,
  }: {
    onOpened?: () => void;
    onShowOutput: (shown: ShownRun) => void;
  } = $props();

  const { scopes, machines, tabs, workspaces } = useApp();

  type Row = { scope: MachineScope; run: ProcessRun; windows: boolean };

  const windowsOn = (machineId: string): boolean =>
    machines.get(machineId)?.info?.platform === 'win32';

  /** Running first, then finished; the newest first in each. */
  const rows = $derived(
    scopes
      .all()
      .filter((s) => !machineAway(machines, s.machineId))
      .flatMap((s): Row[] =>
        s.processes.runs.map((run) => ({ scope: s, run, windows: windowsOn(s.machineId) })),
      )
      .sort(
        (a, b) =>
          Number(a.run.state === 'ended') - Number(b.run.state === 'ended') ||
          b.run.startedAt - a.run.startedAt,
      ),
  );

  let now = $state(Date.now());
  let problem = $state<string | null>(null);
  let opening = $state<string | null>(null);

  onMount(() => {
    const tick = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(tick);
  });

  const placeKey = (r: Row): string => `${r.scope.machineId}\n${r.run.runFolder}`;
  /** Project names found by a run's chats (a run folder no project folder holds); null: none. */
  const resolved = new SvelteMap<string, string | null>();

  // A run folder no project folder holds (a worktree beside its repository):
  // its project is found by its chats, once per folder while the list shows.
  $effect(() => {
    for (const r of rows) {
      const key = placeKey(r);
      if (resolved.has(key)) continue;
      if (projectOfRun(r.scope.places.projects, r.run.runFolder, r.windows)) continue;
      untrack(() => resolved.set(key, null));
      void placeOfRun(r.scope, r.run.runFolder, r.windows).then(
        (p) => p.project && resolved.set(key, p.project.displayName),
        () => {},
      );
    }
  });

  const projectName = (r: Row): string =>
    resolved.get(placeKey(r)) ??
    projectOfRun(r.scope.places.projects, r.run.runFolder, r.windows)?.displayName ??
    r.run.runFolder.split(/[\\/]/).filter(Boolean).at(-1) ??
    r.run.runFolder;

  /** A running run's uptime ("40s", "12m", "3h"), or how a finished one ended. */
  const detail = (run: ProcessRun): string => {
    if (run.state === 'running') {
      return now - run.startedAt < 60_000
        ? `${Math.max(0, Math.floor((now - run.startedAt) / 1000))}s`
        : relativeTime(run.startedAt, now);
    }
    if (run.state === 'stopping') return 'stopping…';
    if (run.endReason === 'restart') return 'Stopped by restart';
    if (run.endReason === 'stopped') return 'stopped';
    return run.exitCode === null || run.exitCode === undefined
      ? 'exited'
      : `exited ${run.exitCode}`;
  };

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    problem = null;
    try {
      await fn();
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
  };

  const open = (r: Row): void => {
    if (opening !== null) return;
    opening = r.run.runId;
    void act(async () => {
      const { chat, project } = await placeOfRun(r.scope, r.run.runFolder, r.windows);
      if (project) resolved.set(placeKey(r), project.displayName);
      if (!chat) {
        onShowOutput({ machineId: r.scope.machineId, run: r.run });
        return;
      }
      const ref = { machineId: r.scope.machineId, sessionId: chat.sessionId };
      tabs.openTab(ref);
      workspaces.of(chatKey(ref)).openFromChat({
        kind: 'process',
        key: r.run.key,
        name: r.run.name,
        folder: folderIn(chat.cwd, r.run.runFolder, r.windows) ?? '',
        entry: r.run.entry,
      });
      onOpened?.();
    }).finally(() => (opening = null));
  };
</script>

<div class="flex min-w-0 flex-col text-xs" data-processes-list>
  {#if problem}
    <p class="bg-destructive/10 text-destructive mb-1 rounded px-2 py-1" role="alert">{problem}</p>
  {/if}
  {#if rows.length === 0}
    <p class="text-muted-foreground px-2 py-1.5" role="status">No processes running</p>
  {:else}
    <ul class="flex min-w-0 flex-col gap-0.5" aria-label="Processes">
      {#each rows as r (`${r.scope.machineId}/${r.run.runId}`)}
        {@const run = r.run}
        {@const failed = runFailed(run)}
        {@const ended = run.state === 'ended'}
        <li class="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            class={cn(
              'hover:bg-accent focus-visible:ring-ring/50 flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 text-left outline-none focus-visible:ring-2',
              isPhone ? 'min-h-11' : 'h-7',
            )}
            title="Show the output of {run.name}"
            disabled={opening !== null}
            onclick={() => open(r)}
          >
            {#if failed}
              <XIcon class="text-destructive size-3 shrink-0" aria-hidden="true" />
            {:else}
              <span
                class={cn(
                  'size-2 shrink-0 rounded-full',
                  ended ? 'border-muted-foreground border' : 'bg-green-600 dark:bg-green-400',
                )}
                aria-hidden="true"
              ></span>
            {/if}
            <span class={cn('max-w-40 shrink-0 truncate font-medium', failed && 'text-destructive')}
              >{run.name}</span
            >
            <span class="text-muted-foreground max-w-32 min-w-0 truncate">{projectName(r)}</span>
            {#if machines.several}
              <MachineIcon
                machineId={r.scope.machineId}
                badgeClass="bg-muted max-w-24 shrink-0 truncate rounded px-1 text-[0.6875rem]"
              />
            {/if}
            <span
              class={cn(
                'ml-auto shrink-0 tabular-nums',
                failed ? 'text-destructive' : 'text-muted-foreground',
              )}>{detail(run)}</span
            >
            {#if !ended && run.port !== undefined}
              <span class="text-muted-foreground shrink-0 tabular-nums">:{run.port}</span>
            {/if}
          </button>
          {#if ended}
            <IconButton
              label="Dismiss {run.name}"
              side="left"
              onclick={() => void act(() => r.scope.processes.dismiss(run.runId))}
            >
              <XIcon />
            </IconButton>
          {:else}
            <IconButton
              label="Restart {run.name}"
              onclick={() =>
                void act(() => r.scope.processes.restart(run.runId, SHELL_DEFAULT_SIZE))}
            >
              <RotateCwIcon />
            </IconButton>
            <IconButton
              label="Stop {run.name}"
              side="left"
              disabled={run.state === 'stopping'}
              onclick={() => void act(() => r.scope.processes.stop(run.runId))}
            >
              <SquareIcon />
            </IconButton>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

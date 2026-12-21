<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import {
    SHELL_DEFAULT_SIZE,
    terminalText,
    type OutputSnippet,
    type ProcessRun,
    type ShellSize,
  } from '@threadgarden/protocol';
  import MessageSquarePlusIcon from '@lucide/svelte/icons/message-square-plus';
  import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
  import SquareIcon from '@lucide/svelte/icons/square';
  import { onMount, untrack } from 'svelte';
  import { chatFiles } from '#lib/components/chat/files-context.js';
  import { elapsed } from '#lib/components/chat/format.js';
  import { folderOf } from '#lib/components/chat/shell-format.js';
  import { SNIPPET_MAX_LINES } from '#lib/components/composer/tags.js';
  import EditorMenu from '#lib/components/files/EditorMenu.svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { copyText, isPhone, openExternal } from '#lib/native.js';
  import { combosFor, matchesCombo, shortcut } from '#lib/shortcuts.js';
  import { useApp } from '#lib/state/context.js';
  import { runFailed } from '#lib/state/processes.svelte.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import type { ShellOutput } from '#lib/state/shell-output.js';
  import type { ProcessTabSpec } from '#lib/state/workspaces.svelte.js';
  import { createTerminal, type TerminalHandle } from '#lib/terminal/xterm.js';
  import { cn } from '#lib/utils.js';

  /**
   * A process's output tab (spec "The output tab"): its header, a terminal
   * filling the tab (typing goes to the running process), and handing output
   * to Claude. It shows the newest run of its process: after a restart, the
   * new one. Closing it lets go of the output; the process runs on. Shown
   * outside a chat (`sessionId` null: the processes indicator's dialog), it
   * has no Start again and nothing to add output to.
   */
  let {
    scope,
    sessionId,
    tab,
    machineName,
    local,
    onAddToChat,
  }: {
    scope: MachineScope;
    /** The chat it's a tab of; null outside a chat. */
    sessionId: string | null;
    tab: ProcessTabSpec;
    machineName: string;
    /** The machine's localhost is this device's (This PC, or its WSL worker): the port opens here. */
    local: boolean;
    /** Absent outside a chat: no Add to chat. */
    onAddToChat?: (s: OutputSnippet) => void;
  } = $props();

  const { machines } = useApp();
  /** The chat's files: paths in the output open them (none outside a chat). */
  const files = chatFiles();
  const processes = $derived(scope.processes);
  const run = $derived(processes.latest(tab.key));
  const runId = $derived(run?.runId ?? null);
  const ended = $derived(!run || run.state === 'ended');
  const failed = $derived(!!run && runFailed(run));
  const home = $derived(machines.get(scope.machineId)?.info?.home ?? '');

  let host = $state<HTMLDivElement | null>(null);
  let term = $state.raw<TerminalHandle | null>(null);
  let output = $state.raw<ShellOutput | null>(null);
  let now = $state(Date.now());
  let stopAsked = $state(false);
  let busy = $state(false);
  let problem = $state<string | null>(null);
  /** Why the last path clicked in the output didn't open: apart from Stop's and Restart's errors. */
  let linkNote = $state<string | null>(null);

  /** The run's state in words once it ended. */
  const endText = (r: ProcessRun | undefined): string => {
    if (!r) return 'Not running';
    if (r.endReason === 'restart') return 'Stopped by restart';
    if (r.endReason === 'stopped') return 'Stopped';
    return r.exitCode === null || r.exitCode === undefined ? 'Exited' : `Exited ${r.exitCode}`;
  };

  const folder = $derived(run ? folderOf(run.runFolder, home) : tab.folder || '.');
  const portUrl = $derived(
    run?.port === undefined ? null : (run.url ?? `http://localhost:${run.port}/`),
  );

  /** The size the terminal has here (for a start, a restart). */
  const size = (): ShellSize => {
    const t = term?.term;
    return t && t.cols >= 2 && t.rows >= 2 ? { cols: t.cols, rows: t.rows } : SHELL_DEFAULT_SIZE;
  };

  const fail = (err: unknown): void => {
    problem = err instanceof Error ? err.message : String(err);
  };

  onMount(() => {
    if (!host) return;
    const h = createTerminal(host, {
      disableStdin: untrack(() => ended),
      onInput: (data) => {
        const r = untrack(() => run);
        if (r && r.state !== 'ended') processes.input(r.runId, data).catch(() => {});
      },
      onResize: (s) => {
        const r = untrack(() => run);
        if (r && r.state !== 'ended') processes.resize(r.runId, s).catch(() => {});
      },
      links: {
        // Read on each hover: the machine, the folder and the files' availability can change.
        settings: () => ({
          localhost: local,
          files: files?.available ? { cwd: files.cwd, base: tab.folder } : null,
          hardWraps: machines.get(scope.machineId)?.info?.platform === 'win32',
        }),
        openFile: (ref) => {
          linkNote = null;
          void files?.open({ kind: 'file', ...ref }).then((note) => (linkNote = note));
        },
      },
    });
    term = h;
    const tick = setInterval(() => (now = Date.now()), 1000);
    return () => {
      clearInterval(tick);
      term = null;
      h.dispose();
    };
  });

  // A run shown now that is live (started, restarted, known at last) is told the size here,
  // even the size sent before: a run that wasn't live then never got it.
  let sizedRun: string | null = null;
  $effect(() => {
    const h = term;
    const id = runId;
    if (!h || id === null || ended || id === sizedRun) return;
    sizedRun = id;
    untrack(() => {
      h.forgetSize();
      h.sendSize();
    });
  });

  // The output of the run shown, held while it is (a restart's new run is held instead).
  $effect(() => {
    const id = runId;
    const p = processes;
    if (id === null) {
      output = null;
      return;
    }
    output = untrack(() => p.hold(id));
    return () => p.release(id);
  });

  // The output, then each new chunk; another run's output (a restart) redraws.
  let drawn = false;
  $effect(() => {
    const h = term;
    const out = output;
    if (!h || !out) return;
    const text = out.text();
    if (drawn) h.write(text, true);
    else if (text) h.replay(text);
    drawn = true;
    return out.listen((data, reset) => h.write(data, reset));
  });

  $effect(() => {
    if (term) term.term.options.disableStdin = ended;
  });

  $effect(() => {
    if (ended) stopAsked = false;
  });

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    problem = null;
    busy = true;
    try {
      await fn();
    } catch (err) {
      fail(err);
    } finally {
      busy = false;
    }
  };

  const stop = (): void => {
    const r = run;
    if (!r) return;
    stopAsked = true;
    void act(() => processes.stop(r.runId)).then(() => {
      if (problem) stopAsked = false;
    });
  };
  const restart = (): void => {
    const r = run;
    if (r) void act(() => processes.restart(r.runId, size()));
  };
  const startAgain = (): void => {
    const id = sessionId;
    if (id !== null) void act(() => processes.start(id, tab.folder, tab.entry, size()));
  };

  /** Text for Claude: what the terminal shows, without escapes or blank lines at the end. */
  const add = (text: string): void => {
    if (!text || !onAddToChat) return;
    onAddToChat({
      kind: 'output',
      name: run?.name ?? tab.name,
      command: run?.command ?? '',
      folder: tab.folder,
      text,
    });
  };

  /** The last screenful of output, at most `SNIPPET_MAX_LINES` lines. */
  const addRecent = (): void => {
    const lines = terminalText(output?.text() ?? '').split('\n');
    const rows = Math.min(term?.term.rows ?? SHELL_DEFAULT_SIZE.rows, SNIPPET_MAX_LINES);
    add(lines.slice(-rows).join('\n'));
  };

  const addSelection = (): void => add(terminalText(term?.selection() ?? ''));

  const copySelection = (): void => {
    const text = term?.selection() ?? '';
    if (text) void copyText(text).catch(() => {});
  };

  /** Alt+K (⌥⌘K on macOS), before the terminal takes it as a keystroke. */
  const onkeydowncapture = (e: KeyboardEvent): void => {
    if (!combosFor(shortcut('file-add-to-chat')).some((c) => matchesCombo(e, c))) return;
    e.preventDefault();
    e.stopPropagation();
    addSelection();
  };

  const openPort = (e: MouseEvent): void => {
    e.preventDefault();
    if (portUrl) void openExternal(portUrl).catch(() => {});
  };
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-process-tab>
  <div
    class={cn(
      'flex shrink-0 items-center gap-2 border-b pr-1.5 pl-3 text-xs',
      isPhone ? 'h-11' : 'h-8',
    )}
  >
    <span
      class="text-muted-foreground flex min-w-0 flex-1 items-center gap-1 truncate"
      data-testid="process-header"
    >
      <span class={cn('font-medium', failed ? 'text-destructive' : 'text-foreground')}
        >▶ {run?.name ?? tab.name}</span
      >
      {#if run}<span class="truncate font-mono">· {run.command}</span>{/if}
      <span class="truncate" title={run?.runFolder}>· {folder}</span>
      <span class="inline-flex items-center gap-1"
        >· <MachineIcon decorative machineId={scope.machineId} />{machineName}</span
      >
      {#if ended}
        <span class={cn(failed && 'text-destructive')} role="status">· {endText(run)}</span>
      {:else if run}
        <span class="tabular-nums">· {elapsed(now - run.startedAt)}</span>
      {/if}
      {#if !ended && run?.port !== undefined}
        <span>·</span>
        {#if local && portUrl}
          <a
            href={portUrl}
            class="text-foreground hover:underline"
            title="Open {portUrl} in the browser"
            onclick={openPort}>:{run.port} ↗</a
          >
        {:else}
          <span title="Port {run.port} on {machineName}">:{run.port}</span>
        {/if}
      {/if}
    </span>
    <div class="flex shrink-0 items-center gap-0.5">
      {#if isPhone && onAddToChat}
        <!-- The phone has no right-click or keys: Add to chat is a button. -->
        <IconButton label="Add to chat" disabled={!term} onclick={addSelection}>
          <MessageSquarePlusIcon />
        </IconButton>
      {/if}
      {#if ended}
        {#if sessionId !== null}
          <button
            type="button"
            class="hover:bg-muted rounded border px-2 py-0.5 disabled:opacity-60"
            disabled={busy}
            onclick={startAgain}>Start again</button
          >
        {/if}
      {:else}
        <IconButton label="Restart" disabled={busy} onclick={restart}>
          <RotateCwIcon />
        </IconButton>
        <IconButton
          label={stopAsked || run?.state === 'stopping' ? 'Stopping…' : 'Stop'}
          disabled={stopAsked || run?.state === 'stopping'}
          onclick={stop}
        >
          <SquareIcon />
        </IconButton>
      {/if}
      {#if onAddToChat}
        <button
          type="button"
          class="hover:bg-muted rounded border px-2 py-0.5 disabled:opacity-60"
          disabled={!output}
          onclick={addRecent}>Add recent output</button
        >
      {/if}
    </div>
  </div>
  {#if problem}
    <div class="bg-destructive/10 text-destructive shrink-0 px-3 py-1 text-xs" role="alert">
      {problem}
    </div>
  {/if}
  {#if linkNote}
    <div class="bg-destructive/10 text-destructive shrink-0 px-3 py-1 text-xs" role="alert">
      {linkNote}
    </div>
  {/if}
  <EditorMenu onAddToChat={onAddToChat ? addSelection : undefined} onCopy={copySelection}>
    <div
      bind:this={host}
      class="bg-background min-h-0 flex-1 overflow-hidden p-1"
      data-terminal
      role="presentation"
      {onkeydowncapture}
    ></div>
  </EditorMenu>
</div>

<script lang="ts">
  import type { ShellRun } from '@threadgarden/protocol';
  import type { Terminal } from '@xterm/xterm';
  import { onMount, untrack } from 'svelte';
  import type { ShellOutput } from '#lib/state/shell-output.js';
  import { folderIn } from '#lib/terminal/links.js';
  import { createTerminal, type TerminalHandle } from '#lib/terminal/xterm.js';
  import {
    SHELL_BLOCK_ROWS,
    SHELL_SCROLLBACK_LINES,
    shellFooter,
    shellTitle,
  } from '../shell-format';
  import { chatFiles } from '../files-context';

  /**
   * A `!` command's live terminal in the chat: title, Stop, an xterm terminal
   * (keystrokes go to the running command; nothing once it ended) and a footer.
   * It draws at the run's width and scrolls sideways when the pane is narrower.
   * Only the window the user is typing in (the starter, or one with focus)
   * resizes the run, so another window never changes a run it isn't using.
   */
  let {
    run,
    output,
    machineName,
    home,
    local,
    hardWraps,
    autofocus = false,
    onInput,
    onResize,
    onStop,
  }: {
    run: ShellRun;
    output: ShellOutput;
    machineName: string;
    home: string;
    /** The machine's localhost is this device's: its addresses in the output are links. */
    local: boolean;
    /** Its output comes wrapped with line breaks (a Windows machine): see `LinkSettings`. */
    hardWraps: boolean;
    autofocus?: boolean;
    onInput: (data: string) => void;
    onResize: (size: { cols: number; rows: number }) => void;
    onStop: () => void;
  } = $props();

  let host = $state<HTMLDivElement | null>(null);
  let term = $state.raw<TerminalHandle | null>(null);
  let stopAsked = $state(false);
  /** Why the last path clicked in the output didn't open. */
  let note = $state<string | null>(null);
  let focused = false;
  /** The chat's files: paths in the output open them. */
  const files = chatFiles();
  let now = $state(Date.now());

  const running = $derived(run.state === 'running');
  const ended = $derived(run.state === 'ended');
  const title = $derived(shellTitle(run, machineName, home));
  const footer = $derived(shellFooter(run, now));
  const rowsShown = (r: ShellRun): number => Math.min(r.rows, SHELL_BLOCK_ROWS);

  let lineHeight = $state(17);
  /**
   * Rows of content to show: the last used line of the buffer (or, until the
   * command ends, the cursor's row), 2 at least, 24 at most.
   */
  let usedRows = $state(2);

  const measure = (t: Terminal): void => {
    const h = t.element?.clientHeight;
    if (h && t.rows) lineHeight = h / t.rows;
    const buf = t.buffer.active;
    let last = 0;
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf.getLine(i)?.translateToString(true).trim()) {
        last = i + 1;
        break;
      }
    }
    // A prompt waiting on a blank last line stays in view.
    if (untrack(() => run.state) !== 'ended') {
      const cursorRow = buf.baseY + buf.cursorY + 1 - buf.viewportY;
      last = Math.max(last, Math.min(t.rows, cursorRow));
    }
    usedRows = Math.min(SHELL_BLOCK_ROWS, Math.max(2, last, buf.baseY > 0 ? t.rows : 0));
  };

  onMount(() => {
    if (!host) return;
    // Replies the terminal makes while replaying old output never reach the command (`createTerminal`).
    const h = createTerminal(host, {
      size: { cols: run.cols, rows: rowsShown(run) },
      scrollback: SHELL_SCROLLBACK_LINES,
      disableStdin: run.state !== 'running',
      onInput: (data) => {
        if (untrack(() => run.state) === 'running') onInput(data);
      },
      // Tells the service how big the terminal is here (same size twice is skipped).
      onResize,
      onDrawn: () => measure(h.term),
      links: {
        settings: () => {
          // Run outside the chat's folder, its relative paths aren't the folder's: a same-named
          // file there would open. Its output has no path links then.
          const base = files?.available ? folderIn(run.cwd, files.cwd) : null;
          return {
            localhost: local,
            files: files && base !== null ? { cwd: files.cwd, base } : null,
            hardWraps,
          };
        },
        openFile: (ref) => {
          note = null;
          void files?.open({ kind: 'file', ...ref }).then((n) => (note = n));
        },
      },
    });
    term = h;
    if (autofocus) {
      focused = true;
      h.sendSize();
      h.term.focus();
    }

    const watchWidth =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (focused) h.sendSize();
          })
        : null;
    watchWidth?.observe(host);
    const tick = setInterval(() => (now = Date.now()), 1000);

    return () => {
      clearInterval(tick);
      watchWidth?.disconnect();
      term = null;
      h.dispose();
    };
  });

  /**
   * The output as its own value: the props come spread from one object, so
   * reading `output` directly would redraw whenever the run (or focus) changed.
   * A derived passes on only a different output (another run's).
   */
  const shown = $derived(output);

  // The scrollback, then each new chunk; a reset (or another run's output) redraws.
  let drawnOn: TerminalHandle | null = null;
  $effect(() => {
    const h = term;
    const out = shown;
    if (!h) return;
    const redraw = drawnOn === h;
    drawnOn = h;
    const text = out.text();
    if (redraw) h.write(text, true);
    else if (text) h.replay(text);
    else measure(h.term);
    return out.listen((data, reset) => h.write(data, reset));
  });

  $effect(() => {
    if (term) term.term.options.disableStdin = !running;
  });

  // Another window (or the service) resized the run: draw at its width.
  $effect(() => {
    const t = term?.term;
    const cols = run.cols;
    const rows = rowsShown(run);
    if (t && (t.cols !== cols || t.rows !== rows)) {
      t.resize(cols, rows);
      measure(t);
    }
  });

  $effect(() => {
    if (ended) stopAsked = false;
  });

  const stop = (): void => {
    stopAsked = true;
    onStop();
  };
  const onfocusin = (): void => {
    focused = true;
    term?.sendSize();
  };
  const onfocusout = (): void => {
    focused = false;
    term?.forgetSize();
  };
</script>

<div
  class="bg-background my-1 overflow-hidden rounded-md border text-xs"
  role="group"
  aria-label="Command output"
  data-shell-block
>
  <div class="bg-muted/50 flex items-center gap-2 border-b px-2 py-1">
    <span class="min-w-0 flex-1 truncate font-mono" {title}>{title}</span>
    {#if !ended}
      <button
        type="button"
        class="hover:bg-muted rounded border px-2 py-0.5 disabled:opacity-60"
        disabled={stopAsked || run.state === 'stopping'}
        onclick={stop}>{stopAsked || run.state === 'stopping' ? 'Stopping…' : 'Stop'}</button
      >
    {/if}
  </div>
  <div
    bind:this={host}
    {onfocusin}
    {onfocusout}
    data-terminal
    class="overflow-x-auto overflow-y-hidden p-1"
    style:height="{usedRows * lineHeight + 8}px"
  ></div>
  {#if note}
    <div class="text-destructive border-t px-2 py-1" role="alert">{note}</div>
  {/if}
  <div class="text-muted-foreground border-t px-2 py-1 tabular-nums">{footer}</div>
</div>

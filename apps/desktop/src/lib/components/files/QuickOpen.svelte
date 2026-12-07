<script lang="ts" module>
  /** Files asked for per query. */
  export const QUICK_OPEN_LIMIT = 50;
</script>

<script lang="ts">
  import SearchIcon from '@lucide/svelte/icons/search';
  import PickerKeyHints from '#lib/components/PickerKeyHints.svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { editorFocus } from '#lib/files/editor-focus.svelte.js';
  import { baseName, parentOf } from '#lib/files/paths.js';
  import { supportsFiles } from '#lib/projects.js';
  import { notSupportedText } from '#lib/service/client.js';
  import { currentPlatform } from '#lib/shortcuts.js';
  import { useApp } from '#lib/state/context.js';
  import { machineAway, machineNameOf } from '#lib/state/machines.svelte.js';
  import { chatKey, parseChatKey } from '#lib/state/refs.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import type { Workspace } from '#lib/state/workspaces.svelte.js';
  import { cn } from '#lib/utils.js';
  import FileTypeIcon from './FileTypeIcon.svelte';

  /**
   * Quick open (Ctrl/Cmd+P, editor groups spec "VS Code key layer"): finds a
   * file of the chat in front by name (`files.suggest`, the same ranking as
   * the @ picker) and opens it in that chat, its editor taking the focus.
   * Nothing typed: the chat's open files, then the folder's. Arrows (and
   * Ctrl/Cmd+P again) move, Enter opens, Esc closes. Desktop only.
   */
  const { tabs, scopes, machines, workspaces } = useApp();

  type Target = {
    scope: MachineScope;
    workspace: Workspace;
    cwd: string;
    /** Why there is nothing to search (the machine has no files methods, is away…). */
    note: string | null;
  };

  let open = $state(false);
  let target = $state.raw<Target | null>(null);
  let query = $state('');
  /** The files listed, as paths in the chat's folder. */
  let results = $state.raw<string[]>([]);
  let answered = $state(false);
  let problem = $state<string | null>(null);
  let active = $state(0);
  let input = $state<HTMLInputElement | null>(null);
  /** A file was chosen: the focus goes to its editor, not back where it was. */
  let chose = false;
  /** The last query asked, and the last answered: Enter between them waits. */
  let latest = 0;
  let settled = 0;
  /** Enter came while a query was out: its first file opens when it answers. */
  let enterWaiting = false;

  /** The chat in front, if any. */
  const targetNow = (): Target | null => {
    const key = tabs.analyticsShown ? null : tabs.active;
    const ref = key ? parseChatKey(key) : null;
    const scope = ref ? scopes.get(ref.machineId) : undefined;
    if (!ref || !scope) return null;
    const name = machineNameOf(machines, ref.machineId);
    const cwd = scope.chats.get(ref.sessionId)?.summary?.cwd ?? '';
    const note = !supportsFiles(machines.get(ref.machineId))
      ? notSupportedText(name)
      : machineAway(machines, ref.machineId)
        ? `${name} isn't connected.`
        : cwd === ''
          ? "This chat's folder isn't known yet."
          : null;
    return { scope, workspace: workspaces.of(chatKey(ref)), cwd, note };
  };

  /** The chat's open files, the newest first. */
  const openFiles = (t: Target): string[] =>
    t.workspace.tabs.flatMap((x) => (x.kind === 'file' ? [x.path] : [])).reverse();

  const search = (text: string): void => {
    const t = target;
    if (!t || t.note) return;
    const q = text.trim();
    const seq = ++latest;
    t.scope.interaction.suggestFiles(t.cwd, q, QUICK_OPEN_LIMIT).then(
      (found) => {
        if (seq !== latest) return;
        settled = seq;
        const files = found.flatMap((f) => (f.kind === 'file' ? [f.path] : []));
        results = q === '' ? [...new Set([...openFiles(t), ...files])] : files;
        answered = true;
        problem = null;
        active = 0;
        if (enterWaiting) {
          enterWaiting = false;
          choose(results[0]);
        }
      },
      (err: unknown) => {
        if (seq !== latest) return;
        settled = seq;
        enterWaiting = false;
        results = [];
        answered = true;
        problem = err instanceof Error ? err.message : String(err);
      },
    );
  };

  const show = (t: Target): void => {
    target = t;
    query = '';
    results = t.note ? [] : openFiles(t);
    answered = false;
    problem = null;
    active = 0;
    chose = false;
    enterWaiting = false;
    open = true;
    search('');
  };

  const optionId = (i: number): string => `quick-open-option-${i}`;

  const move = (delta: number): void => {
    if (results.length === 0) return;
    active = (active + delta + results.length) % results.length;
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  };

  const choose = (path: string | undefined): void => {
    const t = target;
    if (!path || !t) return;
    chose = true;
    open = false;
    // In the editor group last used, else beside the chat (a tab open comes forward).
    const id = t.workspace.openFromChat({ kind: 'file', path });
    editorFocus.doc = t.workspace.doc(id) ?? null;
  };

  const onInput = (e: Event): void => {
    query = (e.currentTarget as HTMLInputElement).value;
    search(query);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Enter' && !e.isComposing) {
      // The rows shown answer an older query: open the first of the latest's.
      if (settled !== latest) enterWaiting = true;
      else choose(results[active]);
    } else return;
    e.preventDefault();
  };

  /**
   * Ctrl/Cmd+P, read by its letter (`event.key`) as the window's other keys
   * and the shortcuts help have it (the editor's keys go by their place).
   */
  const isQuickOpenKey = (e: KeyboardEvent): boolean => {
    const mac = currentPlatform() === 'mac';
    const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    return mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p';
  };

  /** Ctrl/Cmd+P: opens it for the chat in front; while open, the next file. */
  const onWindowKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.isComposing) return;
    if (!isQuickOpenKey(e)) return;
    // Never the webview's own Ctrl+P (print).
    e.preventDefault();
    if (open) return move(1);
    if (e.repeat) return;
    // Another modal dialog owns the keyboard (one closing, this one too, doesn't).
    const modal = document.querySelector(
      '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])',
    );
    if (modal) return;
    const t = targetNow();
    if (t) show(t);
  };

  const shown = $derived(
    results.map((path) => ({ path, name: baseName(path), folder: parentOf(path) })),
  );
</script>

<svelte:window onkeydown={onWindowKey} />

<Dialog.Root bind:open>
  <Dialog.Content
    showCloseButton={false}
    class="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
    onOpenAutoFocus={(e) => {
      e.preventDefault();
      input?.focus();
    }}
    onCloseAutoFocus={(e) => {
      if (chose) e.preventDefault();
    }}
  >
    <Dialog.Title class="sr-only">Open a file</Dialog.Title>
    <Dialog.Description class="sr-only"
      >Find a file of this chat's folder by name.</Dialog.Description
    >
    <div class="flex items-center gap-2 border-b px-3">
      <SearchIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      <input
        bind:this={input}
        role="combobox"
        aria-label="Find a file by name"
        aria-expanded="true"
        aria-controls="quick-open-list"
        aria-autocomplete="list"
        aria-activedescendant={shown.length > 0 ? optionId(active) : undefined}
        class="placeholder:text-muted-foreground h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
        placeholder="Find a file by name…"
        autocomplete="off"
        spellcheck="false"
        disabled={!!target?.note}
        value={query}
        oninput={onInput}
        onkeydown={onKey}
      />
    </div>
    <ul
      id="quick-open-list"
      role="listbox"
      aria-label="Files"
      class="max-h-[min(60vh,28rem)] overflow-y-auto p-1 [scrollbar-width:thin]"
    >
      {#each shown as f, i (f.path)}
        <!-- Keyboard selection happens in the combobox (arrows, Enter); a click picks directly. -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={optionId(i)}
          role="option"
          aria-selected={i === active}
          data-path={f.path}
          title={f.path}
          class={cn(
            'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm',
            i === active && 'bg-accent text-accent-foreground',
          )}
          onmousemove={() => (active = i)}
          onclick={() => choose(f.path)}
        >
          <FileTypeIcon path={f.path} class="size-4" />
          <span class="shrink-0 truncate">{f.name}</span>
          {#if f.folder}
            <span class="text-muted-foreground min-w-0 truncate text-xs">{f.folder}</span>
          {/if}
        </li>
      {/each}
    </ul>
    {#if target?.note}
      <p class="text-muted-foreground px-3 pb-3 text-sm" role="status">{target.note}</p>
    {:else if problem}
      <p class="text-muted-foreground px-3 pb-3 text-sm" role="alert">{problem}</p>
    {:else if answered && shown.length === 0}
      <p class="text-muted-foreground px-3 pb-3 text-sm" role="status">
        {query.trim() ? 'No files match.' : 'No files here.'}
      </p>
    {/if}
    <PickerKeyHints switcher />
  </Dialog.Content>
</Dialog.Root>

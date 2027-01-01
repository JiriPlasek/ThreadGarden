<script lang="ts" module>
  /** Chats shown per query. */
  export const QUICK_LIMIT = 20;
</script>

<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import ArchiveIcon from '@lucide/svelte/icons/archive';
  import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
  import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
  import MessageSquareIcon from '@lucide/svelte/icons/message-square';
  import CircleStopIcon from '@lucide/svelte/icons/circle-stop';
  import GaugeIcon from '@lucide/svelte/icons/gauge';
  import KeyboardIcon from '@lucide/svelte/icons/keyboard';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import SearchIcon from '@lucide/svelte/icons/search';
  import ServerIcon from '@lucide/svelte/icons/server';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import { untrack, type Component } from 'svelte';
  import ProjectIcon from '#lib/components/layout/ProjectIcon.svelte';
  import { isCodexChat } from '#lib/runtime.js';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import PickerKeyHints from '#lib/components/PickerKeyHints.svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { isPhone } from '#lib/native.js';
  import { supportsMove } from '#lib/projects.js';
  import { useApp } from '#lib/state/context.js';
  import { shortcut, type Combo } from '#lib/shortcuts.js';
  import { ARCHIVE_OLDER_DAYS } from '#lib/state/buckets.svelte.js';
  import { askArchiveOlderIn } from '#lib/state/merged-list.svelte.js';
  import { mergeQuickHits, type MachineHit } from '#lib/state/quick-search.js';
  import { chatKey, parseChatKey } from '#lib/state/refs.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import type { QuickHit } from '#lib/state/sessions.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * Ctrl/Cmd+K quick switcher (spec §6.1): searches chat titles, projects and
   * full text across all projects with one `search.quick` per keystroke (the
   * service answers within its 50 ms budget; an answer overtaken by a newer
   * query is dropped). Enter opens the chat or focuses its tab. Also hosts
   * commands: "New chat in…", "Stop all work", "Usage" (v1.3), "Analytics" (v1.3),
   * "Machines", "Settings", "Keyboard shortcuts",
   * and in Active or a project "Archive chats older than 30 days…"; with more
   * than one machine, "Move to…" for the active tab's chat (move-chat §3). Archived
   * matches come last, in their own "Archived" group (v1.2 §3).
   *
   * Machines: every connected machine is searched at once (`QUICK_LIMIT`
   * each), the answers merged by the service's score and cut to `QUICK_LIMIT`;
   * a hit opens on its machine, and carries a machine chip while more than one
   * machine is paired.
   */
  const { interaction, tabs, lifecycle, places, usageAccounts, scopes, machines } = useApp();

  type Command = {
    id: string;
    label: string;
    icon: Component;
    run: () => void;
    /** Shown at the end of the row: the key that does the same from anywhere. */
    keys?: Combo;
  };
  type Row = { key: string; hit: MachineHit; command?: never } | { key: string; command: Command };

  /** The tidy action applies to Active or to the selected project. */
  const archiveOlderCommand = $derived.by((): Command | null => {
    const p = places.selected;
    if (p.kind !== 'active' && p.kind !== 'all' && p.kind !== 'project') return null;
    return {
      id: 'archive-older',
      label: `Archive chats older than ${ARCHIVE_OLDER_DAYS} days…`,
      icon: ArchiveIcon,
      run: () => void askArchiveOlderIn(p, scopes),
    };
  });

  /** Move to… for the chat in the active tab (not a moved-away copy). */
  const moveCommand = $derived.by((): Command | null => {
    const ref = tabs.active ? parseChatKey(tabs.active) : null;
    // Not for a chat whose own machine's service can't move chats (protocol 8).
    if (
      !ref ||
      isCodexChat(ref.sessionId) ||
      !machines.several ||
      !supportsMove(machines.get(ref.machineId))
    )
      return null;
    const chat = scopes.get(ref.machineId)?.chats.get(ref.sessionId);
    if (chat?.movedTo || chat?.summary?.threadOf || chat?.summary?.threads) return null;
    return {
      id: 'move-chat',
      label: 'Move to…',
      icon: ArrowRightLeftIcon,
      run: () => interaction.openMoveChat(ref, chat?.summary ?? null),
    };
  });

  const COMMANDS: Command[] = [
    {
      id: 'new-chat',
      label: 'New chat in…',
      icon: PlusIcon,
      run: () => interaction.openNewChat(),
      keys: shortcut('new-chat').combos[0],
    },
    {
      id: 'stop-all',
      label: 'Stop all work',
      icon: CircleStopIcon,
      run: () => (lifecycle.dialog = 'stopAll'),
    },
    { id: 'usage', label: 'Usage', icon: GaugeIcon, run: () => usageAccounts.open() },
    // Analytics is This PC's history: the phone has none, nor the Machines window.
    ...(isPhone
      ? []
      : [
          {
            id: 'analytics',
            label: 'Analytics',
            icon: ChartColumnIcon,
            run: () => tabs.showAnalytics(),
          },
          { id: 'machines', label: 'Machines', icon: ServerIcon, run: interaction.openMachines },
        ]),
    {
      id: 'settings',
      label: 'Settings',
      icon: SettingsIcon,
      run: () => (interaction.settingsOpen = true),
    },
    {
      id: 'shortcuts',
      label: 'Keyboard shortcuts',
      icon: KeyboardIcon,
      run: () => (interaction.shortcutsOpen = true),
      keys: shortcut('shortcuts').combos[0],
    },
  ];

  let input = $state<HTMLInputElement | null>(null);
  let query = $state('');
  let hits = $state.raw<MachineHit[]>([]);
  let active = $state(0);
  /** The user moved the cursor (arrows or mouse) since the query's first answer. */
  let moved = false;
  /** The last query sent (trimmed): an edit that does not change it sends nothing. */
  let sent = '';
  /** Number of the newest request; older answers are dropped. */
  let latest = 0;

  const commands = $derived.by(() => {
    const all = [...COMMANDS, archiveOlderCommand, moveCommand].filter(
      (c): c is Command => c !== null,
    );
    const q = query.trim().toLowerCase();
    return q ? all.filter((c) => c.label.toLowerCase().includes(q)) : all;
  });
  const local = scopes.local();
  /** This PC's rows keep their plain key; another machine's add the machine. */
  const chatRow = (hit: MachineHit): Row => ({
    key: hit.machineId === local.machineId ? `chat:${hit.sessionId}` : `chat:${chatKey(hit)}`,
    hit,
  });
  /** Hits carry their machine's name while more than one machine is paired. */
  const multi = $derived(machines.several);
  /** A hit's project icon comes from its machine. */
  const iconsOf = (machineId: string) => (scopes.get(machineId) ?? local).places.icons;

  /** Chats, then commands; archived chats last (shown as their own group). */
  const main = $derived<Row[]>([
    ...hits.filter((h) => !h.archived).map(chatRow),
    ...commands.map((command) => ({ key: `cmd:${command.id}`, command })),
  ]);
  const archived = $derived<Row[]>(hits.filter((h) => h.archived).map(chatRow));
  const rows = $derived<Row[]>([...main, ...archived]);

  /**
   * Asks This PC and every connected paired machine at once. Each answer is
   * shown as it lands, merged with the ones before it, so a slow machine never
   * holds back the others; a machine that fails counts as no hits. Answers to
   * an older query are dropped.
   */
  const search = (text: string): void => {
    const q = text.trim();
    if (q === sent) return;
    sent = q;
    const seq = ++latest;
    if (!q) {
      hits = [];
      return;
    }
    const asked: MachineScope[] = [
      local,
      ...scopes.all().filter((s) => s !== local && s.api.status === 'open'),
    ];
    const answers = new Map<string, QuickHit[]>();
    const land = (machineId: string, found: QuickHit[]): void => {
      if (seq !== latest) return;
      // A later answer keeps the cursor on the row the user moved it to; else it stays on top.
      if (answers.size === 0) moved = false;
      const at = moved ? rows[active]?.key : undefined;
      answers.set(machineId, found);
      hits = mergeQuickHits(
        asked.flatMap((s) => {
          const h = answers.get(s.machineId);
          return h ? [{ machineId: s.machineId, hits: h }] : [];
        }),
        QUICK_LIMIT,
      );
      const i = at === undefined ? -1 : rows.findIndex((r) => r.key === at);
      active = Math.max(i, 0);
    };
    for (const s of asked) {
      const machineId = s.machineId;
      s.sessions.quickSearch(q, QUICK_LIMIT).then(
        (found) => land(machineId, found),
        () => land(machineId, []),
      );
    }
  };

  const reset = (): void => {
    query = '';
    hits = [];
    active = 0;
    sent = '';
    latest++;
  };

  const setOpen = (open: boolean): void => {
    if (open) reset();
    interaction.switcherOpen = open;
  };

  // Opened with a letter already typed (Ctrl+K, then a key, in the file editor): searched at once.
  $effect(() => {
    const seed = interaction.switcherSeed;
    if (!interaction.switcherOpen || !seed) return;
    untrack(() => {
      interaction.switcherSeed = '';
      reset();
      query = seed;
      search(seed);
    });
  });

  const choose = (row: Row | undefined): void => {
    if (!row) return;
    setOpen(false);
    if (row.command) row.command.run();
    else tabs.openTab({ machineId: row.hit.machineId, sessionId: row.hit.sessionId });
  };

  const optionId = (i: number): string => `quick-option-${i}`;

  const move = (delta: number): void => {
    if (rows.length === 0) return;
    active = (active + delta + rows.length) % rows.length;
    moved = true;
    document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' });
  };

  const onInput = (e: Event): void => {
    query = (e.currentTarget as HTMLInputElement).value;
    active = 0;
    moved = false;
    search(query);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'Enter' && !e.isComposing) choose(rows[active]);
    else return;
    e.preventDefault();
  };

  /**
   * Ctrl/Cmd+K toggles the switcher from anywhere in the window, but never
   * opens it over another modal dialog (quick open, say): that one has the keys.
   */
  const onWindowKey = (e: KeyboardEvent): void => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return;
    e.preventDefault();
    if (!interaction.switcherOpen && otherModalOpen()) return;
    setOpen(!interaction.switcherOpen);
  };

  /** A modal dialog other than the switcher is open (one closing doesn't count). */
  const otherModalOpen = (): boolean =>
    document.querySelector(
      '[role="dialog"][aria-modal="true"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])',
    ) !== null;
</script>

<svelte:window onkeydown={onWindowKey} />

<Dialog.Root open={interaction.switcherOpen} onOpenChange={setOpen}>
  <Dialog.Content
    showCloseButton={false}
    class="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
    onOpenAutoFocus={(e) => {
      e.preventDefault();
      input?.focus();
      // After a letter typed before it opened: the caret after it, for the next.
      input?.setSelectionRange(input.value.length, input.value.length);
    }}
  >
    <Dialog.Title class="sr-only">Quick switcher</Dialog.Title>
    <Dialog.Description class="sr-only"
      >Search chats by title, project or text, or run a command.</Dialog.Description
    >
    <div class="flex items-center gap-2 border-b px-3">
      <SearchIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      <input
        bind:this={input}
        role="combobox"
        aria-label="Search chats"
        aria-expanded="true"
        aria-controls="quick-list"
        aria-autocomplete="list"
        aria-activedescendant={rows.length > 0 ? optionId(active) : undefined}
        class="placeholder:text-muted-foreground h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
        placeholder="Search chats, projects and messages…"
        autocomplete="off"
        spellcheck="false"
        value={query}
        oninput={onInput}
        onkeydown={onKey}
      />
    </div>
    <ul
      id="quick-list"
      role="listbox"
      aria-label="Chats and commands"
      class="max-h-[min(60vh,28rem)] overflow-y-auto p-1 [scrollbar-width:thin]"
    >
      {#snippet option(row: Row, i: number)}
        <!-- Keyboard selection happens in the combobox (arrows, Enter); a click picks directly. -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <li
          id={optionId(i)}
          data-key={row.key}
          role="option"
          aria-selected={i === active}
          class={cn(
            'flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm',
            i === active && 'bg-accent text-accent-foreground',
          )}
          onmousemove={() => {
            active = i;
            moved = true;
          }}
          onclick={() => choose(row)}
        >
          {#if row.command}
            {@const Icon = row.command.icon}
            <Icon class="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span class="truncate" data-label>{row.command.label}</span>
            {#if row.command.keys}
              <ShortcutHint combos={[row.command.keys]} />
            {/if}
          {:else}
            {#if row.hit.archived}
              <ArchiveIcon
                class="text-muted-foreground mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
            {:else}
              <MessageSquareIcon
                class="text-muted-foreground mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
            {/if}
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="flex min-w-0 items-baseline gap-2">
                <span class="truncate font-medium">{row.hit.title}</span>
                <span
                  class="text-muted-foreground ml-auto flex max-w-[50%] shrink-0 items-center gap-1.5 self-center text-xs"
                >
                  {#if multi}
                    <MachineIcon
                      machineId={row.hit.machineId}
                      badgeClass="bg-muted shrink-0 truncate rounded px-1 text-[0.6875rem]"
                    />
                  {/if}
                  {#if row.hit.projectId}
                    <ProjectIcon
                      projectId={row.hit.projectId}
                      name={row.hit.projectName}
                      icons={iconsOf(row.hit.machineId)}
                    />
                  {/if}
                  <span class="truncate">{row.hit.projectName}</span>
                </span>
              </span>
              {#if row.hit.snippet}
                <span class="text-muted-foreground truncate text-xs">{row.hit.snippet}</span>
              {/if}
            </span>
          {/if}
        </li>
      {/snippet}
      {#each main as row, i (row.key)}
        {@render option(row, i)}
      {/each}
      {#if archived.length > 0}
        <li role="group" aria-label="Archived">
          <div aria-hidden="true" class="text-muted-foreground px-2 pt-2 pb-1 text-xs font-medium">
            Archived
          </div>
          <ul role="presentation">
            {#each archived as row, j (row.key)}
              {@render option(row, main.length + j)}
            {/each}
          </ul>
        </li>
      {/if}
    </ul>
    {#if query.trim() && hits.length === 0 && commands.length === 0}
      <p class="text-muted-foreground px-3 pb-3 text-sm">No matching chats.</p>
    {/if}
    <PickerKeyHints switcher />
  </Dialog.Content>
</Dialog.Root>

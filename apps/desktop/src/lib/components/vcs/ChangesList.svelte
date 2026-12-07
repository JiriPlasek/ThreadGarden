<script lang="ts">
  import { FILES_ERRORS, type GitStatus, type MachineInfo } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import MinusIcon from '@lucide/svelte/icons/minus';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import Undo2Icon from '@lucide/svelte/icons/undo-2';
  import { tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import FileTypeIcon from '#lib/components/files/FileTypeIcon.svelte';
  import { binLabel, binRefusal } from '#lib/components/files/file-actions.js';
  import { baseName, parentOf } from '#lib/files/paths.js';
  import { useApp } from '#lib/state/context.js';
  import { cn } from '#lib/utils.js';
  import {
    TRUNCATED_TEXT,
    changeRows,
    discardQuestion,
    discardRefusedQuestion,
    markOf,
    stateLabel,
    type ChangeRow,
    type GitDiffTarget,
  } from './changes';
  import type { GitPanelState } from './panel-state.svelte';

  /**
   * The Git panel's Changes (spec "Changes"): Unstaged and Staged in the
   * chat's folder, then "Elsewhere in the repository". A row opens its diff
   * (click, Enter); Space stages or unstages it; on hover it shows Stage or
   * Unstage, and Discard for unstaged changes in the chat's folder (never
   * elsewhere, never a conflicted file). Stage all and the counts cover the
   * chat's folder only.
   */
  let {
    ctl,
    status,
    inside,
    chatPath,
    cwd,
    machine,
    onOpenDiff,
  }: {
    ctl: GitPanelState;
    status: GitStatus;
    inside: (path: string) => boolean;
    chatPath: (path: string) => string | null;
    /** The chat's folder (where its bin is, for the confirm's words). */
    cwd: string;
    machine?: Pick<MachineInfo, 'platform' | 'host'>;
    onOpenDiff: (d: GitDiffTarget) => void;
  } = $props();

  const { workspaces } = useApp();

  const lists = $derived(changeRows(status, inside, chatPath));
  const discardable = $derived(lists.unstaged.filter((r) => !r.conflicted));
  /** An action is running: the others wait (and are refused) until it ends. */
  const busy = $derived(ctl.busy !== null);

  /** Most rows a list shows before "Show all". */
  const SHORT = 200;
  const collapsed = new SvelteSet<string>();
  const showAll = new SvelteSet<string>();
  const flip = (set: SvelteSet<string>, key: string): void => {
    if (set.has(key)) set.delete(key);
    else set.add(key);
  };

  const open = (r: ChangeRow): void =>
    onOpenDiff({ path: r.path, source: r.side === 'staged' ? 'git:staged' : 'git:unstaged' });

  const stage = (paths: string[]): Promise<boolean> => ctl.run('stage', (c) => c.stage({ paths }));
  const unstage = (paths: string[]): Promise<boolean> =>
    ctl.run('unstage', (c) => c.unstage({ paths }));

  const toggle = (r: ChangeRow): Promise<boolean> =>
    r.side === 'staged' ? unstage([r.path]) : stage([r.path]);

  /** Space: the row's change moves to the other list; the focus stays in this one. */
  const onRowKey = (e: KeyboardEvent, r: ChangeRow): void => {
    if (e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    // One action at a time: a Space while one runs does nothing.
    if (ctl.busy !== null) return;
    const li = (e.currentTarget as HTMLElement).closest('li');
    const next = (li?.nextElementSibling ?? li?.previousElementSibling)?.querySelector<HTMLElement>(
      'button[data-path]',
    );
    void toggle(r).then(() => tick().then(() => next?.isConnected && next.focus()));
  };

  /**
   * Discard, always asked first (spec "Confirms"). New files go to the bin
   * where the machine has one, as the confirm says (asked of the machine
   * first, `dryRun`); a bin that refuses asks once more before they go for good.
   */
  const discard = async (rows: ChangeRow[]): Promise<void> => {
    if (ctl.busy !== null || rows.length === 0) return;
    const paths = rows.map((r) => r.path);
    const shown = rows.map((r) => r.shown);
    const untracked = rows.filter((r) => r.state === 'untracked').length;
    let trashed = true;
    let refused: string | null = null;
    /** The bin refused: asked again below rather than shown. */
    const binRefused = (code: string, message: string): false | null => {
      if (code !== FILES_ERRORS.trashFailed || untracked === 0 || !trashed) return null;
      refused = binRefusal(message);
      return false;
    };
    if (untracked > 0) {
      const asked = await ctl.run(
        'discard',
        async (c) => void ({ trashed } = await c.discard({ paths, dryRun: true })),
        binRefused,
      );
      if (!asked && refused === null) return;
    }
    if (refused === null) {
      const bin = binLabel(machine, cwd);
      if (!(await workspaces.ask(discardQuestion({ shown, untracked, trashed, bin })))) return;
      const ok = await ctl.run(
        'discard',
        (c) => c.discard(untracked > 0 ? { paths, trash: trashed } : { paths }),
        binRefused,
      );
      if (ok || refused === null) return;
    }
    if (!(await workspaces.ask(discardRefusedQuestion({ reason: refused, shown })))) return;
    await ctl.run('discard', (c) => c.discard({ paths, trash: false }));
  };

  const sectionHeading =
    'text-muted-foreground flex min-w-0 flex-1 items-center gap-1 px-2 pt-2 pb-0.5 text-left text-[0.6875rem] font-semibold tracking-wide uppercase';
  const rowAction =
    'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100';
</script>

{#snippet section(
  key: string,
  title: string,
  rows: ChangeRow[],
  actions?: import('svelte').Snippet,
)}
  {@const isOpen = !collapsed.has(key)}
  <div class="flex items-center pr-1.5">
    <h3 class="m-0 flex min-w-0 flex-1">
      <button
        type="button"
        class={sectionHeading}
        aria-expanded={isOpen}
        onclick={() => flip(collapsed, key)}
      >
        <ChevronRightIcon
          class={cn('size-3 shrink-0 transition-transform', isOpen && 'rotate-90')}
          aria-hidden="true"
        />
        <span class="truncate">{title}</span>
        <span class="font-normal tabular-nums">{rows.length}</span>
      </button>
    </h3>
    {@render actions?.()}
  </div>
  {#if isOpen}
    {@const shown = showAll.has(key) ? rows : rows.slice(0, SHORT)}
    <ul aria-label={title} class="pb-1">
      {#each shown as r (`${r.side}:${r.path}`)}
        {@render row(r)}
      {/each}
    </ul>
    {#if rows.length > SHORT}
      <button
        type="button"
        class="text-primary px-3 pb-1 text-xs hover:underline"
        aria-expanded={showAll.has(key)}
        onclick={() => flip(showAll, key)}
        >{showAll.has(key) ? 'Show less' : `Show all ${rows.length}`}</button
      >
    {/if}
  {/if}
{/snippet}

{#snippet row(r: ChangeRow)}
  {@const mark = markOf(r)}
  {@const origShown = r.orig ? (chatPath(r.orig) ?? r.orig) : undefined}
  {@const label = stateLabel({ ...r, origShown })}
  {@const folder = parentOf(r.shown)}
  {@const gone = r.state === 'deleted' && !r.conflicted}
  <li class="group flex items-center pr-1.5">
    <button
      type="button"
      data-path={r.shown}
      class="hover:bg-accent/60 focus-visible:bg-accent/60 flex min-w-0 flex-1 items-center gap-1.5 rounded py-0.5 pr-1 pl-3 text-left text-xs leading-5 outline-none"
      title="{r.path} · {label}{r.elsewhere ? ` · ${r.side}` : ''}"
      aria-label="{r.shown}, {label}"
      onclick={() => open(r)}
      onkeydown={(e) => onRowKey(e, r)}
    >
      <span
        data-letter
        class={cn('w-3 shrink-0 text-center font-mono text-[0.6875rem] font-semibold', mark.tone)}
        aria-hidden="true">{mark.letter}</span
      >
      <FileTypeIcon path={r.path} class={cn(gone && 'opacity-70')} />
      <span class={cn('shrink-0', gone && 'line-through opacity-70')}>{baseName(r.shown)}</span>
      {#if folder}
        <span class="text-muted-foreground min-w-0 truncate text-[0.6875rem]">{folder}</span>
      {/if}
      {#if r.elsewhere && r.side === 'staged'}
        <span class="text-muted-foreground ml-auto shrink-0 text-[0.625rem]">staged</span>
      {/if}
    </button>
    {#if r.side === 'unstaged' && !r.elsewhere && !r.conflicted}
      <IconButton
        label="Discard changes to {r.shown}"
        side="left"
        class={rowAction}
        unavailable={busy}
        onclick={() => void discard([r])}
      >
        <Undo2Icon />
      </IconButton>
    {/if}
    {#if r.side === 'staged'}
      <IconButton
        label="Unstage {r.shown}"
        side="left"
        class={rowAction}
        unavailable={busy}
        onclick={() => void unstage([r.path])}
      >
        <MinusIcon />
      </IconButton>
    {:else}
      <IconButton
        label="Stage {r.shown}"
        side="left"
        class={rowAction}
        unavailable={busy}
        onclick={() => void stage([r.path])}
      >
        <PlusIcon />
      </IconButton>
    {/if}
  </li>
{/snippet}

{#snippet unstagedActions()}
  {#if discardable.length > 0}
    <IconButton
      label="Discard all"
      side="left"
      unavailable={busy}
      onclick={() => void discard(discardable)}
    >
      <Undo2Icon />
    </IconButton>
  {/if}
  <IconButton
    label="Stage all"
    side="left"
    unavailable={busy}
    onclick={() => void stage(lists.unstaged.map((r) => r.path))}
  >
    <PlusIcon />
  </IconButton>
{/snippet}

{#snippet stagedActions()}
  <IconButton
    label="Unstage all"
    side="left"
    unavailable={busy}
    onclick={() => void unstage(lists.staged.map((r) => r.path))}
  >
    <MinusIcon />
  </IconButton>
{/snippet}

<div data-git-changes>
  {#if status.truncated}
    <p class="text-muted-foreground px-3 pt-2 text-xs" role="status">{TRUNCATED_TEXT}</p>
  {/if}
  {#if lists.unstaged.length + lists.staged.length + lists.elsewhere.length === 0}
    <p class="text-muted-foreground px-3 pt-2 pb-1 text-xs">No changes.</p>
  {/if}
  {#if lists.unstaged.length > 0}
    {@render section('unstaged', 'Unstaged', lists.unstaged, unstagedActions)}
  {/if}
  {#if lists.staged.length > 0}
    {@render section('staged', 'Staged', lists.staged, stagedActions)}
  {/if}
  {#if lists.elsewhere.length > 0}
    {@render section('elsewhere', 'Elsewhere in the repository', lists.elsewhere)}
  {/if}
</div>

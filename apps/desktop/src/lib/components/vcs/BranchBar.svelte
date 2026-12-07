<script lang="ts">
  import { GIT_ERRORS, type GitBranch, type GitStatus } from '@threadgarden/protocol';
  import ArrowDownToLineIcon from '@lucide/svelte/icons/arrow-down-to-line';
  import ArrowUpFromLineIcon from '@lucide/svelte/icons/arrow-up-from-line';
  import CheckIcon from '@lucide/svelte/icons/check';
  import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
  import CloudDownloadIcon from '@lucide/svelte/icons/cloud-download';
  import BranchIcon from '@lucide/svelte/icons/git-branch';
  import UploadIcon from '@lucide/svelte/icons/upload';
  import { tick } from 'svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
  import { useApp } from '#lib/state/context.js';
  import { NO_REMOTE_TEXT } from './changes';
  import type { GitPanelState } from './panel-state.svelte';

  /**
   * The Git panel's branch bar (spec "Branch bar"): the branch (or a detached
   * HEAD) with ahead and behind against its upstream; its menu switches,
   * creates from here, and deletes a branch that is fully merged; remote-only
   * branches (after a Fetch) check out as tracking branches. Fetch, Pull and
   * Push (Publish with no upstream). On the phone: the branch, Pull and Push.
   */
  let {
    ctl,
    status,
    phone = false,
  }: {
    ctl: GitPanelState;
    status: GitStatus;
    phone?: boolean;
  } = $props();

  const { workspaces } = useApp();

  let branches = $state.raw<GitBranch[]>([]);
  const local = $derived(branches.filter((b) => b.remote === null));
  const remotes = $derived(
    [...new Set(branches.filter((b) => b.remote !== null).map((b) => b.remote!))].sort(),
  );
  const deletable = $derived(local.filter((b) => !b.current));

  const short = $derived(status.head?.slice(0, 7) ?? '');
  const name = $derived(status.branch ?? `Detached at ${short}`);
  const branchLabel = $derived(status.branch ? `Branch ${status.branch}` : name);

  const loadBranches = async (): Promise<void> => {
    try {
      branches = (await ctl.client?.branches())?.branches ?? [];
    } catch (err) {
      branches = [];
      void err;
    }
  };

  const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

  /** Switches; refused for local changes (`DIRTY`), the bar offers Stash and switch. */
  const checkout = (branch: string, remote?: string): Promise<boolean> =>
    ctl.run(
      'checkout',
      (c) => c.checkout(remote ? { branch, remote } : { branch }),
      (code, message) =>
        code === GIT_ERRORS.dirty
          ? { ...ctl.problemOf(code, message), switchTo: { branch, ...(remote ? { remote } : {}) } }
          : null,
    );

  const deleteBranch = async (b: string): Promise<void> => {
    const ok = await workspaces.ask({
      title: `Delete branch ${b}?`,
      description: '',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (ok) await ctl.run('deleteBranch', (c) => c.deleteBranch({ name: b }));
  };

  // ── New branch, typed in place ─────────────────────────────────────────
  let creating = $state(false);
  let newName = $state('');
  let input = $state<HTMLInputElement | null>(null);

  const startCreate = async (): Promise<void> => {
    creating = true;
    newName = '';
    await tick();
    input?.focus();
  };

  const create = async (): Promise<void> => {
    const n = newName.trim();
    // One at a time: a second Enter while it is being made does nothing.
    if (!n || ctl.busy !== null) return;
    const ok = await ctl.run('createBranch', (c) => c.createBranch({ name: n, checkout: true }));
    if (ok) creating = false;
  };

  const onNameKey = (e: KeyboardEvent): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void create();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      creating = false;
    }
  };

  const pushable = $derived(ctl.pushable);
  const noRemote = $derived(!!status.branch && !status.upstream && !status.defaultRemote);
  const pushWhy = $derived(
    !status.branch ? 'Not on a branch.' : !status.head ? 'No commits yet.' : null,
  );
  const busy = $derived(ctl.busy !== null);
</script>

<div
  class="flex min-h-8 shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5 border-b py-0.5 pr-1.5 pl-2"
>
  {#if phone}
    <span class="flex min-w-0 items-center gap-1 text-xs font-medium">
      <BranchIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      <span class="truncate">{name}</span>
    </span>
  {:else}
    <DropdownMenu.Root onOpenChange={(open) => open && void loadBranches()}>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <button
            {...props}
            type="button"
            class="hover:bg-accent/60 flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-xs font-medium"
            aria-label={branchLabel}
            title={status.upstream ? `${name} · tracking ${status.upstream}` : name}
          >
            <BranchIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
            <span class="truncate">{name}</span>
            <ChevronDownIcon class="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
          </button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="start" class="max-h-96 min-w-48 overflow-y-auto">
        {#each local as b (b.name)}
          <DropdownMenu.Item
            class="py-1 text-xs"
            disabled={busy}
            onSelect={() => {
              if (!b.current) void checkout(b.name);
            }}
          >
            <CheckIcon class={b.current ? '' : 'invisible'} aria-hidden="true" />
            {b.name}
          </DropdownMenu.Item>
        {/each}
        {#each remotes as remote (remote)}
          <DropdownMenu.Separator />
          <div
            data-menu-label
            class="text-muted-foreground px-2 py-1 text-[0.6875rem] font-semibold"
            role="presentation"
          >
            {remote}
          </div>
          {#each branches.filter((b) => b.remote === remote) as b (b.name)}
            <DropdownMenu.Item class="py-1 text-xs" onSelect={() => void checkout(b.name, remote)}>
              <span class="invisible size-4" aria-hidden="true"></span>
              {remote}/{b.name}
            </DropdownMenu.Item>
          {/each}
        {/each}
        <DropdownMenu.Separator />
        <DropdownMenu.Item class="py-1 text-xs" disabled={busy} onSelect={() => void startCreate()}>
          New branch…
        </DropdownMenu.Item>
        {#if deletable.length > 0}
          <DropdownMenu.Separator />
          {#each deletable as b (b.name)}
            <DropdownMenu.Item
              class="py-1 text-xs"
              disabled={busy}
              onSelect={() => void deleteBranch(b.name)}
            >
              Delete {b.name}…
            </DropdownMenu.Item>
          {/each}
        {/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/if}
  {#if status.ahead > 0}
    <span
      class="text-muted-foreground text-[0.6875rem] tabular-nums"
      title={plural(status.ahead, 'commit') + ' to push'}>↑{status.ahead}</span
    >
  {/if}
  {#if status.behind > 0}
    <span
      class="text-muted-foreground text-[0.6875rem] tabular-nums"
      title={plural(status.behind, 'commit') + ' to pull'}>↓{status.behind}</span
    >
  {/if}
  {#if status.upstreamGone}
    <span
      class="text-[0.6875rem] text-amber-700 dark:text-amber-300"
      title="{status.upstream} is gone from the remote">Upstream gone</span
    >
  {/if}
  {#if status.branch && status.head === null}
    <span class="text-muted-foreground text-[0.6875rem]">No commits yet</span>
  {/if}
  <div class="ml-auto flex shrink-0 items-center gap-0.5">
    {#if !phone}
      <IconButton
        label="Fetch"
        unavailable={busy}
        onclick={() => void ctl.run('fetch', (c) => c.fetch())}
      >
        <CloudDownloadIcon />
      </IconButton>
    {/if}
    <IconButton
      label="Pull"
      unavailable={busy}
      onclick={() => void ctl.run('pull', (c) => c.pull())}
    >
      <ArrowDownToLineIcon />
    </IconButton>
    {#if noRemote}
      <span class="text-muted-foreground px-1 text-[0.6875rem]">{NO_REMOTE_TEXT}</span>
    {:else if pushable === 'publish'}
      <IconButton label="Publish" unavailable={busy} onclick={() => void ctl.push()}>
        <UploadIcon />
      </IconButton>
    {:else}
      <IconButton
        label={pushWhy ? `Push. ${pushWhy}` : 'Push'}
        unavailable={busy || pushable === null}
        onclick={() => void ctl.push()}
      >
        <ArrowUpFromLineIcon />
      </IconButton>
    {/if}
  </div>
</div>
{#if creating}
  <div class="flex items-center gap-1 border-b px-2 py-1">
    <input
      bind:this={input}
      type="text"
      aria-label="New branch name"
      placeholder="New branch name"
      bind:value={newName}
      onkeydown={onNameKey}
      spellcheck="false"
      autocomplete="off"
      autocapitalize="off"
      class="border-input focus-visible:border-ring focus-visible:ring-ring/50 h-6 min-w-0 flex-1 rounded border bg-transparent px-1.5 text-xs outline-none focus-visible:ring-2"
    />
    <button
      type="button"
      class="bg-background hover:bg-muted h-6 rounded border px-2 text-xs"
      disabled={busy}
      onclick={() => void create()}>Create</button
    >
    <button
      type="button"
      class="text-muted-foreground hover:text-foreground h-6 px-1 text-xs"
      onclick={() => (creating = false)}>Cancel</button
    >
  </div>
{/if}

<script lang="ts">
  import type { GitStatus } from '@threadgarden/protocol';
  import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
  import { untrack } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
  import { ariaKeyShortcuts, formatCombos, shortcut } from '#lib/shortcuts.js';
  import { cn } from '#lib/utils.js';
  import { NO_REMOTE_TEXT, PUSHED_TEXT, elsewhereNote, isStaged, stagedElsewhere } from './changes';
  import type { CommitDraft, GitPanelState } from './panel-state.svelte';

  /**
   * The commit box (spec "Commit"): a summary, a description that grows,
   * Amend, and Commit (Ctrl/⌘+Enter) with Commit & push in its menu. Commit
   * waits for something staged (Amend allows an empty stage). While a merge
   * is in progress the box holds its prepared message and Commit concludes
   * it; a rebase, cherry-pick, revert or `git am` has Continue instead,
   * enabled once no file is conflicted ("Calls made after the builder check").
   */
  let {
    ctl,
    status,
    draft,
    inside,
    working = false,
    agentName = 'Claude',
  }: {
    ctl: GitPanelState;
    /** The chat's draft (`commitDraft`): it outlives the panel being closed. */
    draft: CommitDraft;
    status: GitStatus;
    inside: (path: string) => boolean;
    /** The chat's agent is mid-turn: a hint, never a block. */
    working?: boolean;
    agentName?: string;
  } = $props();

  const continues = $derived(
    status.state === 'rebasing' ||
      status.state === 'cherry-picking' ||
      status.state === 'reverting' ||
      status.state === 'applying',
  );
  const conflicted = $derived(status.entries.some((e) => e.conflicted));
  const staged = $derived(status.entries.filter(isStaged).length);
  const elsewhere = $derived(stagedElsewhere(status, inside));

  /** Why Amend is off (null: it isn't). */
  const amendBlocked = $derived(
    status.head === null
      ? 'No commit to amend yet.'
      : status.state !== 'none'
        ? 'Finish what is in progress first.'
        : status.headPushed
          ? PUSHED_TEXT
          : null,
  );
  $effect(() => {
    if (amendBlocked && draft.amend) draft.amend = false;
  });

  const canCommit = $derived(
    draft.summary.trim() !== '' &&
      ctl.busy === null &&
      (status.state === 'merging' ? !conflicted : staged > 0 || draft.amend),
  );

  // A merge in progress fills the box with its prepared message (MERGE_MSG), once.
  $effect(() => {
    const s = status;
    if (s.state !== 'merging' || !s.mergeMessage) return;
    const key = `${s.stateRef ?? ''}:${s.head ?? ''}`;
    untrack(() => {
      if (key === draft.prefilled || draft.summary !== '' || draft.description !== '') return;
      draft.prefilled = key;
      fill(s.mergeMessage!);
    });
  });

  const fill = (message: string): void => {
    const [first = '', ...rest] = message.replace(/\r\n/g, '\n').split('\n');
    draft.summary = first;
    draft.description = rest.join('\n').trim();
  };

  /** Amend ticked on an empty box: HEAD's message, to edit. */
  const onAmend = async (): Promise<void> => {
    const head = status.head;
    if (!draft.amend || !head || draft.summary.trim() !== '' || !ctl.client) return;
    try {
      const c = await ctl.client.show({ sha: head });
      if (draft.amend && draft.summary.trim() === '') fill(c.message);
    } catch {
      // The box stays empty; the user types the message.
    }
  };

  const commit = async (thenPush: boolean): Promise<void> => {
    if (!canCommit) return;
    const desc = draft.description.trim();
    const { amend } = draft;
    const ok = await ctl.run('commit', (c) =>
      c.commit({ summary: draft.summary.trim(), ...(desc ? { description: desc } : {}), amend }),
    );
    if (!ok) return;
    draft.summary = '';
    draft.description = '';
    draft.amend = false;
    if (!thenPush) return;
    // The push goes by the status after the commit.
    await ctl.store.refresh();
    await ctl.push();
  };

  /** Why Commit & push is off when the commit itself isn't (null: it isn't). */
  const pushOff = $derived(
    !status.branch
      ? 'Not on a branch.'
      : status.head === null
        ? 'Commit first, then Publish.'
        : ctl.pushable === null
          ? NO_REMOTE_TEXT
          : undefined,
  );

  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    e.preventDefault();
    void commit(false);
  };

  const field =
    'border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 w-full rounded-md border bg-transparent px-2 text-xs outline-none focus-visible:ring-2';
  const combos = shortcut('git-commit').combos;
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="space-y-1.5 border-t px-2 pt-2 pb-2" data-git-commit onkeydown={onKey}>
  {#if working}
    <p class="text-muted-foreground text-xs" role="status">{agentName} is working in this chat</p>
  {/if}
  {#if continues}
    <Button
      size="xs"
      class="w-full"
      disabled={conflicted || ctl.busy !== null}
      title={conflicted ? 'Stage every conflicted file first.' : undefined}
      onclick={() => void ctl.run('continue', (c) => c.continue())}>Continue</Button
    >
    <p class="text-muted-foreground text-[0.6875rem]">Continue keeps the commit's message.</p>
  {:else}
    <input
      type="text"
      aria-label="Commit summary"
      placeholder="Summary"
      bind:value={draft.summary}
      class={cn(field, 'h-7')}
      spellcheck="true"
    />
    <textarea
      aria-label="Commit description"
      placeholder="Description"
      bind:value={draft.description}
      rows="2"
      class={cn(field, 'field-sizing-content max-h-48 min-h-12 resize-none py-1')}></textarea>
    <div class="flex items-center gap-2">
      <label
        class={cn(
          'flex items-center gap-1.5 text-xs select-none',
          amendBlocked && 'text-muted-foreground',
        )}
        title={amendBlocked ?? 'Replace the last commit with this one'}
      >
        <input
          type="checkbox"
          bind:checked={draft.amend}
          disabled={amendBlocked !== null}
          onchange={() => void onAmend()}
        />
        Amend
      </label>
      <div class="ml-auto flex items-center">
        <Button
          size="xs"
          class="rounded-r-none"
          disabled={!canCommit}
          title="Commit ({formatCombos(combos).join(', ')})"
          aria-keyshortcuts={ariaKeyShortcuts(combos)}
          onclick={() => void commit(false)}>Commit</Button
        >
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                size="xs"
                class="rounded-l-none border-l border-l-black/15 px-1"
                aria-label="More commit actions"
                disabled={!canCommit}
              >
                <ChevronDownIcon />
              </Button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="min-w-36">
            <DropdownMenu.Item
              class="py-1 text-xs"
              disabled={!canCommit || ctl.pushable === null}
              title={pushOff}
              onSelect={() => void commit(true)}
            >
              Commit & push
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </div>
    </div>
    {#if amendBlocked === PUSHED_TEXT}
      <p class="text-muted-foreground text-[0.6875rem]">{PUSHED_TEXT}</p>
    {/if}
    {#if elsewhere.length > 0}
      <p class="text-muted-foreground text-[0.6875rem]" title={elsewhere.join('\n')}>
        {elsewhereNote(elsewhere.length)}
      </p>
    {/if}
  {/if}
</div>

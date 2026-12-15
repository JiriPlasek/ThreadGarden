<script lang="ts">
  import {
    GIT_ERRORS,
    PULL_REQUESTS_CAPABILITY,
    type ChatItem,
    type MachineInfo,
  } from '@threadgarden/protocol';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import XIcon from '@lucide/svelte/icons/x';
  import { untrack } from 'svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { gitClient } from '#lib/git/git-client.js';
  import { gitStatuses, type GitStatuses } from '#lib/git/git-status.svelte.js';
  import { shortcut } from '#lib/shortcuts.js';
  import type { Api } from '#lib/state/api.js';
  import { cn } from '#lib/utils.js';
  import BranchBar from './BranchBar.svelte';
  import ChangesList from './ChangesList.svelte';
  import CommitBox from './CommitBox.svelte';
  import HistoryList from './HistoryList.svelte';
  import InProgressBar from './InProgressBar.svelte';
  import PullRequestList from './PullRequestList.svelte';
  import StashList from './StashList.svelte';
  import { STASH_STALE_TEXT, switchStashMessage, type GitDiffTarget } from './changes';
  import { GitPanelState, commitDraft } from './panel-state.svelte';

  /**
   * The Git panel beside a chat (spec "App"), in the Activity and Files
   * panels' place: top to bottom the branch bar, a sequence in progress, the
   * Changes, the commit box, History and Stashes. Status comes from the
   * chat's shared store (`gitStatusFor`), asked again while the panel shows
   * (`markVisible`). Failures show in one bar with Dismiss. On the phone it
   * is a sheet over the chat with the Changes, Commit, Pull and Push only.
   */
  let {
    chatKey,
    api,
    statuses = gitStatuses,
    machineName,
    machine,
    cwd = '',
    working = false,
    agentName = 'Claude',
    overlay = false,
    sheet = false,
    element = $bindable(null),
    items = [],
    onReview,
    onOpenDiff,
    onClose,
  }: {
    /** The chat (`machineId/sessionId`). */
    chatKey: string;
    /** The chat's machine's client; null while it is away. */
    api: Pick<Api, 'request'> | null;
    /** Where the chat's status store lives (the app's; a test's own). */
    statuses?: GitStatuses;
    machineName: string;
    /** The chat's machine (its bin's name). */
    machine?: Pick<MachineInfo, 'platform' | 'host' | 'capabilities'>;
    items?: readonly ChatItem[];
    onReview?: (url: string) => void;
    /** The chat's folder. */
    cwd?: string;
    /** The chat's agent is mid-turn. */
    working?: boolean;
    agentName?: string;
    /** A drawer over the chat (narrow panes); Esc closes it. */
    overlay?: boolean;
    /** The phone: a sheet over the whole chat. */
    sheet?: boolean;
    element?: HTMLElement | null;
    /** Opens a diff tab (`openGitDiff`). */
    onOpenDiff: (d: GitDiffTarget) => void;
    onClose: () => void;
  } = $props();

  const store = $derived(statuses.of(chatKey));
  const client = $derived(api ? gitClient(api, store.sessionId) : null);
  const ctl = new GitPanelState({
    client: () => client,
    store: () => store,
    machineName: () => machineName,
  });

  // Shown: status is asked now and again while it shows (the store's triggers and poll).
  $effect(() => {
    const key = chatKey;
    return untrack(() => statuses.markVisible(key));
  });
  /** The chat's commit draft: kept while the panel is closed (a diff opened over it). */
  const draft = $derived(commitDraft(statuses, chatKey));

  const status = $derived(store.status);
  let history = $state<HistoryList | null>(null);

  const onScroll = (e: Event): void => {
    const el = e.currentTarget as HTMLElement;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80) void history?.nearEnd();
  };

  /** Stash and switch: the changes go to a stash named for the switch, then it switches. */
  const stashAndSwitch = async (to: { branch: string; remote?: string }): Promise<void> => {
    const message = switchStashMessage(to.branch);
    let sha: string | undefined;
    await ctl.run('stash', async (c) => {
      ({ sha } = await c.stash({ message, includeUntracked: true }));
      await c.checkout(
        to.remote ? { branch: to.branch, remote: to.remote } : { branch: to.branch },
      );
    });
    if (sha) ctl.switchStash = { message, sha };
  };

  /** Apply on the Stash and switch line: that stash, by its sha (nothing pops by itself). */
  const applySwitchStash = async (): Promise<void> => {
    const s = ctl.switchStash;
    if (!s) return;
    const ok = await ctl.run(
      'apply',
      async (c) => {
        const { stashes } = await c.stashList();
        const at = stashes.find((x) => x.sha === s.sha);
        if (!at) throw new Error('That stash is gone.');
        await c.stashApply({ index: at.index, expect: s.sha, pop: false });
        ctl.stashApplied(s.sha);
      },
      (code, m) => (code === GIT_ERRORS.stale ? { code, text: STASH_STALE_TEXT } : null),
    );
    if (ok) ctl.stashApplied(s.sha);
  };

  const bar = 'bg-background hover:bg-muted h-6 shrink-0 rounded border px-2 text-xs';
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  bind:this={element}
  aria-label="Git"
  role={sheet ? 'dialog' : undefined}
  data-state={sheet ? 'open' : undefined}
  data-overlay={overlay || undefined}
  data-git-panel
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
    <h2 class="mr-auto shrink-0 text-xs font-semibold">Git</h2>
    {#if client}
      <IconButton label="Refresh Git" onclick={() => void store.refresh()}>
        <RefreshCwIcon />
      </IconButton>
    {/if}
    <IconButton
      label="Hide Git"
      shortcut={sheet ? undefined : shortcut('git-toggle').combos[0]}
      side="left"
      onclick={onClose}
    >
      <XIcon />
    </IconButton>
  </div>

  {#if !status}
    <p class="text-muted-foreground px-3 py-4 text-xs" role="status">
      {store.error ?? 'Loading…'}
    </p>
  {:else}
    <BranchBar {ctl} {status} phone={sheet} />
    {#if ctl.problem}
      <div
        class="bg-destructive/10 text-destructive flex shrink-0 items-start gap-1 px-3 py-1.5 text-xs"
        role="alert"
      >
        <div class="min-w-0 flex-1">
          {#if ctl.problem.verbatim}
            <pre class="max-h-40 overflow-auto font-mono text-[0.6875rem] whitespace-pre-wrap">{ctl
                .problem.text}</pre>
          {:else}
            <p>{ctl.problem.text}</p>
          {/if}
          {#if ctl.problem.switchTo}
            {@const to = ctl.problem.switchTo}
            <button
              type="button"
              class={cn(bar, 'text-foreground mt-1')}
              disabled={ctl.busy !== null}
              onclick={() => void stashAndSwitch(to)}>Stash and switch</button
            >
          {/if}
        </div>
        <button
          type="button"
          class="text-muted-foreground hover:text-foreground shrink-0"
          aria-label="Dismiss"
          onclick={ctl.dismiss}
        >
          <XIcon class="size-3.5" aria-hidden="true" />
        </button>
      </div>
    {/if}
    {#if store.error}
      <p class="text-muted-foreground shrink-0 px-3 py-1 text-xs" role="status">{store.error}</p>
    {/if}
    {#if ctl.switchStash}
      <div class="flex shrink-0 items-center gap-1 border-b px-3 py-1.5 text-xs">
        <p class="min-w-0 flex-1" role="status">
          Your changes are in the stash "{ctl.switchStash.message}".
        </p>
        <button
          type="button"
          class={bar}
          disabled={ctl.busy !== null}
          onclick={() => void applySwitchStash()}>Apply</button
        >
        <button
          type="button"
          class="text-muted-foreground hover:text-foreground shrink-0"
          aria-label="Dismiss the stash note"
          onclick={() => (ctl.switchStash = null)}
        >
          <XIcon class="size-3.5" aria-hidden="true" />
        </button>
      </div>
    {/if}
    {#if ctl.note}
      <p class="text-muted-foreground shrink-0 px-3 py-1 text-xs" role="status">{ctl.note}</p>
    {/if}
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="git-scroll" onscroll={onScroll}>
      {#if status.state !== 'none'}
        <InProgressBar {ctl} {status} chatPath={store.chatPath} {onOpenDiff} />
      {/if}
      {#if api && machine?.capabilities.includes(PULL_REQUESTS_CAPABILITY)}
        <PullRequestList {api} sessionId={store.sessionId} {status} {items} {onReview} />
      {/if}
      <ChangesList
        {ctl}
        {status}
        inside={store.insideChat}
        chatPath={store.chatPath}
        {cwd}
        {machine}
        {onOpenDiff}
      />
      <CommitBox {ctl} {status} {draft} inside={store.insideChat} {working} {agentName} />
      {#if !sheet}
        <HistoryList
          bind:this={history}
          {ctl}
          {status}
          generation={store.generation}
          chatPath={store.chatPath}
          {onOpenDiff}
        />
        <StashList {ctl} generation={store.generation} />
      {/if}
    </div>
  {/if}
</section>

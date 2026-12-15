<script lang="ts">
  import {
    PullRequestsSchema,
    type ChatItem,
    type GitStatus,
    type PullRequest,
    type PullRequests,
  } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import GitPullRequestIcon from '@lucide/svelte/icons/git-pull-request';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import { untrack } from 'svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { relativeTime } from '#lib/format/time.js';
  import { openExternal } from '#lib/native.js';
  import type { Api } from '#lib/state/api.js';
  import { cn } from '#lib/utils.js';

  let {
    api,
    sessionId,
    status,
    items,
    onReview,
  }: {
    api: Pick<Api, 'request'>;
    sessionId: string;
    status: GitStatus;
    items: readonly ChatItem[];
    onReview?: (url: string) => void;
  } = $props();

  let open = $state(false);
  let loading = $state(false);
  let error = $state('');
  let page = $state.raw<PullRequests | null>(null);
  let round = 0;
  const root = $derived(status.repoRoot);
  const remote = $derived(status.defaultRemote);

  const load = async () => {
    if (loading) return;
    const mine = ++round;
    loading = true;
    error = '';
    try {
      const result = await api.request('github.pullRequests', { sessionId });
      if (mine !== round) return;
      // Build browser links only from a validated github.com slug and PR number.
      const parsed = PullRequestsSchema.safeParse(result);
      if (!parsed.success) throw new Error('Invalid pull request list.');
      page = parsed.data;
    } catch (e) {
      if (mine !== round) return;
      page = null;
      error = e instanceof Error ? e.message : 'Could not load pull requests.';
    } finally {
      if (mine === round) loading = false;
    }
  };

  // No GitHub traffic until expanded. Don't follow the frequent git status poll.
  $effect(() => {
    if (!open) return;
    void api;
    void sessionId;
    void root;
    void remote;
    untrack(() => void load());
    const timer = setInterval(() => {
      if (!document.hidden && page) void load();
    }, 120_000);
    return () => {
      clearInterval(timer);
      round++;
      loading = false;
      page = null;
      error = '';
    };
  });

  // Match a URL in the loaded conversation (including gh output), not bare
  // numbers that could be issues or PRs for an unrelated repository.
  const mentioned = $derived.by(() => {
    const found = new Set<number>();
    if (!page) return found;
    const repo = page.repository.toLowerCase();
    for (const item of items) {
      const text =
        item.kind === 'user'
          ? item.text
          : item.kind === 'assistantText'
            ? item.markdown
            : item.kind === 'toolCall'
              ? item.resultText
              : undefined;
      if (!text) continue;
      for (const match of text.matchAll(
        /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/gi,
      )) {
        if (match[1]!.toLowerCase() === repo) found.add(Number(match[2]));
      }
    }
    return found;
  });
  const upstream = $derived(
    remote && status.upstream?.startsWith(`${remote}/`) && !status.upstreamGone
      ? status.upstream.slice(remote.length + 1)
      : null,
  );
  const current = (pr: PullRequest) =>
    !pr.fork &&
    status.branch !== null &&
    (status.upstream ? upstream === pr.head : status.branch === pr.head);
  const rank = (pr: PullRequest) => (current(pr) ? 0 : mentioned.has(pr.number) ? 1 : 2);
  const rows = $derived(page?.requests.slice().sort((a, b) => rank(a) - rank(b)) ?? []);
  // Only an up-to-date branch tracking this repository can start a PR here.
  // GitHub shows the comparison and asks the user to confirm publication.
  const compare = $derived(
    page?.defaultBranch &&
      upstream &&
      upstream !== page.defaultBranch &&
      status.branch &&
      !status.ahead &&
      !status.behind &&
      !rows.some(current)
      ? `https://github.com/${page.repository}/compare/${encodeURIComponent(page.defaultBranch)}...${encodeURIComponent(upstream)}?expand=1`
      : null,
  );
  const checks = {
    passed: 'Checks passed',
    failed: 'Checks failed',
    pending: 'Checks pending',
    none: 'No checks',
    unknown: 'Checks unknown',
  };
  const review = {
    approved: 'Approved',
    changes: 'Changes requested',
    required: 'Review required',
    none: 'No review',
  };

  const browse = async (url: string) => {
    try {
      await openExternal(url);
    } catch {
      error = 'Could not open GitHub in the browser.';
    }
  };
</script>

<div class="border-b pb-1">
  <h3 class="m-0 flex items-center pr-1.5">
    <button
      type="button"
      class="text-muted-foreground hover:text-foreground flex h-7 min-w-0 flex-1 items-center gap-1 px-2 text-left text-[0.6875rem] font-semibold tracking-wide uppercase"
      aria-expanded={open}
      onclick={() => (open = !open)}
    >
      <ChevronRightIcon
        class={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')}
        aria-hidden="true"
      />
      <GitPullRequestIcon class="size-3.5 shrink-0" aria-hidden="true" />
      Pull requests
      {#if page}<span class="font-normal tabular-nums">{page.total}</span>{/if}
    </button>
    {#if open}
      <IconButton label="Refresh pull requests" disabled={loading} onclick={() => void load()}>
        <RefreshCwIcon class={loading ? 'animate-spin' : ''} />
      </IconButton>
    {/if}
  </h3>
  {#if open}
    {#if error}<p class="text-destructive px-3 py-1 text-xs" role="alert">{error}</p>{/if}
    {#if !page && loading}
      <p class="text-muted-foreground px-3 py-1 text-xs" role="status">Loading pull requests…</p>
    {:else if page}
      {@const repo = `https://github.com/${page.repository}`}
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground flex max-w-full items-center gap-1 px-3 pb-1 text-xs hover:underline"
        onclick={() => void browse(`${repo}/pulls`)}
      >
        <span class="truncate">{page.repository}</span><ExternalLinkIcon
          class="size-3 shrink-0"
          aria-hidden="true"
        />
      </button>
      {#if compare}
        {@const url = compare}
        <button
          type="button"
          class="bg-background hover:bg-muted mx-3 my-1 rounded border px-1.5 py-1 text-xs"
          title="Compare {upstream} against {page.defaultBranch} on GitHub"
          onclick={() => void browse(url)}
        >
          New pull request <ExternalLinkIcon class="inline size-3" aria-hidden="true" />
        </button>
      {/if}
      {#if rows.length === 0}
        <p class="text-muted-foreground px-3 py-1 text-xs">No open pull requests.</p>
      {:else}
        {#if page.total > rows.length}
          <p class="text-muted-foreground px-3 text-xs">
            Showing the {rows.length} most recently updated.
          </p>
        {/if}
        <ul
          aria-label="Open pull requests"
          class="max-h-80 divide-y overflow-y-auto"
          aria-busy={loading}
        >
          {#each rows as pr (pr.number)}
            {@const url = `${repo}/pull/${pr.number}`}
            <li class="space-y-1 px-3 py-2 text-xs">
              <div class="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
                <span class="text-muted-foreground">#{pr.number}</span>
                {#if pr.draft}<span class="bg-muted rounded px-1">Draft</span>{/if}
                {#if current(pr)}<span class="bg-primary/10 text-primary rounded px-1"
                    >This branch</span
                  >{/if}
                {#if mentioned.has(pr.number)}<span class="bg-muted rounded px-1">In chat</span
                  >{/if}
                <span class="text-muted-foreground ml-auto">{relativeTime(pr.updatedAt)}</span>
              </div>
              <button
                type="button"
                class="hover:text-primary block text-left font-medium wrap-anywhere hover:underline"
                title="Open #{pr.number} on GitHub"
                onclick={() => void browse(url)}
              >
                {pr.title}
                <ExternalLinkIcon class="inline size-3" aria-hidden="true" />
              </button>
              <p class="text-muted-foreground truncate" title="{pr.head} → {pr.base}">
                {pr.author ? `@${pr.author}` : 'Deleted user'} · {pr.head} → {pr.base}
              </p>
              <div class="flex flex-wrap gap-x-2 gap-y-1 text-[0.6875rem]">
                <button
                  type="button"
                  title="Open checks for #{pr.number}"
                  onclick={() => void browse(`${url}/checks`)}
                  class={cn(
                    'hover:underline',
                    pr.checks === 'failed'
                      ? 'text-destructive'
                      : pr.checks === 'passed'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-muted-foreground',
                  )}
                >
                  {checks[pr.checks]}
                </button>
                <span class={pr.review === 'changes' ? 'text-destructive' : 'text-muted-foreground'}
                  >{review[pr.review]}</span
                >
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
                <button
                  type="button"
                  class="text-muted-foreground space-x-1 hover:underline"
                  title="Open changed files for #{pr.number}"
                  onclick={() => void browse(`${url}/files`)}
                >
                  <span>{pr.files} {pr.files === 1 ? 'file' : 'files'}</span>
                  <span class="text-emerald-700 dark:text-emerald-400">+{pr.additions}</span>
                  <span class="text-destructive">−{pr.deletions}</span>
                </button>
                {#if onReview}
                  <button
                    type="button"
                    aria-label="Draft review request for #{pr.number}"
                    title="Add a review prompt to the message box"
                    class="bg-background hover:bg-muted ml-auto rounded border px-1.5 py-0.5"
                    onclick={() => onReview?.(url)}>Ask for review</button
                  >
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  {/if}
</div>

<script lang="ts">
  import type { GitCommit, GitCommitDetail, GitStatus } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import CopyIcon from '@lucide/svelte/icons/copy';
  import { untrack } from 'svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import FileTypeIcon from '#lib/components/files/FileTypeIcon.svelte';
  import { fullTime, relativeTime } from '#lib/format/time.js';
  import { appendCommits } from '#lib/git/git-client.js';
  import { baseName, parentOf } from '#lib/files/paths.js';
  import { copyText } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { cn } from '#lib/utils.js';
  import { MARKS, stateLabel, type GitDiffTarget } from './changes';
  import { graphRows, type GraphRow } from './history-graph';
  import { codeOf, type GitPanelState } from './panel-state.svelte';

  /**
   * The current branch's History (spec "History"): collapsed at first and
   * remembered, newest first with a lane graph drawn from the parents,
   * loading more as the panel scrolls (`nearEnd`). A commit opens to its
   * message and files; a file opens that commit's diff; the hash copies.
   * Reloaded when the repository changes (`generation`).
   */
  let {
    ctl,
    status,
    generation,
    chatPath,
    onOpenDiff,
  }: {
    ctl: GitPanelState;
    status: GitStatus;
    /** The status store's `generation`: bumped by `git.changed`. */
    generation: number;
    chatPath: (path: string) => string | null;
    onOpenDiff: (d: GitDiffTarget) => void;
  } = $props();

  const { settings } = useApp();

  /** Commits asked per page. */
  const PAGE = 50;
  const open = $derived(settings.gitHistoryOpen);

  let commits = $state.raw<GitCommit[]>([]);
  let more = $state(false);
  let loading = $state(false);
  let loaded = $state(false);
  /** How many commits the pages asked so far held (the next page's `skip`). */
  let asked = 0;
  /** Bumped by each reload: a page asked before it is dropped. */
  let round = 0;

  const reload = async (): Promise<void> => {
    const client = ctl.client;
    if (!client) return;
    const mine = ++round;
    loading = true;
    try {
      const page = await client.log({ skip: 0, limit: PAGE });
      if (mine !== round) return;
      commits = page.commits;
      asked = page.commits.length;
      more = page.more;
      loaded = true;
    } catch (err) {
      if (mine !== round) return;
      const { code, message } = codeOf(err);
      ctl.problem = ctl.problemOf(code, message);
    } finally {
      if (mine === round) loading = false;
    }
  };

  /** The panel scrolled near its end: the next page, while there is one. */
  export const nearEnd = async (): Promise<void> => {
    const client = ctl.client;
    if (!open || !more || loading || !loaded || !client) return;
    const mine = round;
    loading = true;
    try {
      const page = await client.log({ skip: asked, limit: PAGE });
      if (mine !== round) return;
      commits = appendCommits(commits, page.commits);
      asked += page.commits.length;
      more = page.more;
    } catch (err) {
      if (mine !== round) return;
      const { code, message } = codeOf(err);
      ctl.problem = ctl.problemOf(code, message);
    } finally {
      if (mine === round) loading = false;
    }
  };

  // Opened, or the repository changed (a commit, a switch, a pull): asked again from the top.
  let lastKey = '';
  $effect(() => {
    if (!open) {
      lastKey = '';
      return;
    }
    const key = `${generation}|${status.head ?? ''}|${status.branch ?? ''}`;
    if (key === lastKey) return;
    lastKey = key;
    untrack(() => void reload());
  });

  // ── one commit opened ───────────────────────────────────────────────────
  let expanded = $state<string | null>(null);
  let detail = $state.raw<GitCommitDetail | null>(null);
  let detailProblem = $state<string | null>(null);

  const toggle = async (sha: string): Promise<void> => {
    if (expanded === sha) {
      expanded = null;
      return;
    }
    expanded = sha;
    detail = null;
    detailProblem = null;
    try {
      const d = await ctl.client?.show({ sha });
      if (expanded === sha && d) detail = d;
    } catch (err) {
      if (expanded !== sha) return;
      const { code, message } = codeOf(err);
      detailProblem = ctl.problemOf(code, message).text;
    }
  };

  const body = (message: string): string =>
    message.replace(/\r\n/g, '\n').split('\n').slice(1).join('\n').trim();

  // ── the graph ───────────────────────────────────────────────────────────
  const rows = $derived(graphRows(commits));
  const LANE = 10;
  const ROW = 24;
  const MID = ROW / 2;
  const lanes = $derived(Math.max(1, ...rows.map((r) => r.width)));
  const graphWidth = $derived(lanes * LANE);
  const x = (lane: number): number => LANE / 2 + lane * LANE;
  const TONES = [
    'text-sky-600 dark:text-sky-400',
    'text-violet-600 dark:text-violet-400',
    'text-emerald-600 dark:text-emerald-400',
    'text-amber-600 dark:text-amber-400',
    'text-rose-600 dark:text-rose-400',
    'text-teal-600 dark:text-teal-400',
  ];
  const tone = (lane: number): string => TONES[lane % TONES.length]!;
  /** A line between two lanes, bent smoothly where it changes lane. */
  const curve = (x1: number, y1: number, x2: number, y2: number): string => {
    const ym = (y1 + y2) / 2;
    return x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`;
  };
  /** The lanes running on below a row (through its opened commit). */
  const below = (r: GraphRow): number[] =>
    [...new Set(r.lines.filter((l) => l.half === 'bottom').map((l) => l.to))].sort();
</script>

{#snippet graph(r: GraphRow)}
  <svg
    data-graph
    width={graphWidth}
    height={ROW}
    viewBox="0 0 {graphWidth} {ROW}"
    class="shrink-0"
    aria-hidden="true"
  >
    {#each r.lines as l, i (i)}
      {@const lane = l.half === 'top' ? l.from : l.to}
      <path
        d={l.half === 'top'
          ? curve(x(l.from), 0, x(l.to), MID)
          : curve(x(l.from), MID, x(l.to), ROW)}
        class={tone(lane)}
        stroke="currentColor"
        stroke-width="1.5"
        fill="none"
      />
    {/each}
    <circle
      cx={x(r.lane)}
      cy={MID}
      r={r.merge ? 3 : 3.5}
      class={cn(tone(r.lane), r.merge && 'fill-background')}
      stroke="currentColor"
      stroke-width={r.merge ? 1.5 : 0}
      fill={r.merge ? undefined : 'currentColor'}
    />
  </svg>
{/snippet}

<div data-git-history>
  <h3 class="m-0">
    <button
      type="button"
      class="text-muted-foreground flex w-full items-center gap-1 border-t px-2 pt-2 pb-0.5 text-left text-[0.6875rem] font-semibold tracking-wide uppercase"
      aria-expanded={open}
      onclick={() => settings.setGitHistoryOpen(!open)}
    >
      <ChevronRightIcon
        class={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')}
        aria-hidden="true"
      />
      History
    </button>
  </h3>
  {#if open}
    {#if loaded && commits.length === 0}
      <p class="text-muted-foreground px-3 py-1 text-xs">No commits yet.</p>
    {:else if !loaded && loading}
      <p class="text-muted-foreground px-3 py-1 text-xs" role="status">Loading…</p>
    {/if}
    {#if commits.length > 0}
      <ol aria-label="History" class="pb-1 pl-1.5">
        {#each commits as c, i (c.sha)}
          {@const r = rows[i]!}
          {@const short = c.sha.slice(0, 7)}
          <li>
            <div class="flex h-6 items-center pr-1.5">
              {@render graph(r)}
              <button
                type="button"
                class={cn(
                  'hover:bg-accent/60 focus-visible:bg-accent/60 flex h-6 min-w-0 flex-1 items-center gap-2 rounded px-1 text-left text-xs outline-none',
                  expanded === c.sha && 'bg-accent/40',
                )}
                aria-label="Commit {short} {c.summary}"
                aria-expanded={expanded === c.sha}
                data-summary={c.summary}
                title={`${c.summary}\n${c.author} · ${fullTime(c.time)} · ${short}`}
                onclick={() => void toggle(c.sha)}
              >
                <span class="min-w-0 flex-1 truncate">{c.summary}</span>
                <span class="text-muted-foreground shrink-0 text-[0.6875rem]"
                  >{relativeTime(c.time)}</span
                >
              </button>
            </div>
            {#if expanded === c.sha}
              <div class="flex">
                <svg
                  width={graphWidth}
                  class="shrink-0 self-stretch"
                  viewBox="0 0 {graphWidth} 10"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {#each below(r) as lane (lane)}
                    <path
                      d="M{x(lane)} 0V10"
                      class={tone(lane)}
                      stroke="currentColor"
                      stroke-width="1.5"
                      vector-effect="non-scaling-stroke"
                    />
                  {/each}
                </svg>
                <div class="min-w-0 flex-1 space-y-1 py-1 pr-1.5 pl-1 text-xs">
                  <div class="text-muted-foreground flex items-center gap-1 text-[0.6875rem]">
                    <span class="min-w-0 truncate" title={c.email}
                      >{c.author} · {fullTime(c.time)}</span
                    >
                    <span class="ml-auto shrink-0 font-mono">{short}</span>
                    <IconButton label="Copy hash" side="left" onclick={() => void copyText(c.sha)}>
                      <CopyIcon />
                    </IconButton>
                  </div>
                  {#if detailProblem}
                    <p class="text-destructive" role="alert">{detailProblem}</p>
                  {:else if !detail}
                    <p class="text-muted-foreground" role="status">Loading…</p>
                  {:else}
                    {#if body(detail.message)}
                      <p class="text-muted-foreground break-words whitespace-pre-wrap">
                        {body(detail.message)}
                      </p>
                    {/if}
                    <ul aria-label="Files in {short}">
                      {#each detail.files as f (f.path)}
                        {@const shown = chatPath(f.path) ?? f.path}
                        {@const origShown = f.orig ? (chatPath(f.orig) ?? f.orig) : undefined}
                        {@const mark = MARKS[f.state]}
                        {@const folder = parentOf(shown)}
                        <li>
                          <button
                            type="button"
                            class="hover:bg-accent/60 flex w-full min-w-0 items-center gap-1.5 rounded py-0.5 pr-1 text-left leading-5"
                            aria-label="{shown}, {stateLabel({
                              state: f.state,
                              conflicted: false,
                              origShown,
                            })}"
                            title={f.path}
                            onclick={() =>
                              onOpenDiff({
                                path: f.path,
                                ...(f.orig ? { orig: f.orig } : {}),
                                source: `git:commit:${c.sha}`,
                              })}
                          >
                            <span
                              class={cn(
                                'w-3 shrink-0 text-center font-mono text-[0.6875rem] font-semibold',
                                mark.tone,
                              )}
                              aria-hidden="true">{mark.letter}</span
                            >
                            <FileTypeIcon path={f.path} />
                            <span
                              class={cn(
                                'shrink-0',
                                f.state === 'deleted' && 'line-through opacity-70',
                              )}>{baseName(shown)}</span
                            >
                            {#if folder}
                              <span class="text-muted-foreground min-w-0 truncate text-[0.6875rem]"
                                >{folder}</span
                              >
                            {/if}
                          </button>
                        </li>
                      {/each}
                    </ul>
                    {#if detail.truncated}
                      <p class="text-muted-foreground text-[0.6875rem]">
                        Too many files to list; showing the first 5,000.
                      </p>
                    {/if}
                  {/if}
                </div>
              </div>
            {/if}
          </li>
        {/each}
      </ol>
      {#if more}
        <button
          type="button"
          class="text-primary px-3 pb-2 text-xs hover:underline"
          disabled={loading}
          onclick={() => void nearEnd()}>{loading ? 'Loading…' : 'Load more'}</button
        >
      {/if}
    {/if}
  {/if}
</div>

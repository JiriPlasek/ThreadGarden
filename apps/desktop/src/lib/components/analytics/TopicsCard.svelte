<script lang="ts">
  import type { AnalyticsTopics } from '@threadgarden/protocol';
  import { Button } from '#lib/components/ui/button/index.js';
  import { useApp } from '#lib/state/context.js';
  import ChartCard from './ChartCard.svelte';
  import DataTable from './DataTable.svelte';
  import { compact, full, usd } from './format';
  import { pausedText, sortedText } from './topics';

  /**
   * Cost, tokens and chats by topic. Off until the user presses "Group by
   * topic": sorting the chats asks a small model, which uses their plan. Then
   * ranked bars by cost, with the sorting's progress and the way off below.
   */
  let { topics, unpriced }: { topics: AnalyticsTopics; unpriced: readonly string[] } = $props();
  const { analytics } = useApp();

  const TITLE = 'Estimated cost by topic';
  const max = $derived(Math.max(0, ...topics.rows.map((r) => r.costUsd ?? 0)));
  const nameOf = (r: AnalyticsTopics['rows'][number]): string =>
    r.topic !== null ? r.name : topics.waiting > 0 ? 'Not sorted yet' : 'Not sorted';
  const cost = (v: number | null): string => (v === null ? '—' : usd(v));
  const paused = $derived(topics.paused ? pausedText(topics.paused, Date.now()) : null);
  /** Turning it on can't help until something else changes. */
  const impossible = $derived(
    topics.paused?.reason === 'noClaude' || topics.paused?.reason === 'settings',
  );
</script>

{#snippet failed()}
  {#if analytics.topicsError}
    <p role="alert" class="text-destructive text-xs">{analytics.topicsError}</p>
  {/if}
{/snippet}

{#if !topics.enabled}
  <figure
    class="bg-background flex min-w-0 flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border p-4"
    aria-labelledby="an-by-topic-title"
    data-chart="an-by-topic"
  >
    <figcaption class="min-w-0 flex-1 basis-72">
      <h3 id="an-by-topic-title" class="text-sm font-medium">{TITLE}</h3>
      <p class="text-muted-foreground text-xs">
        Claude's small Haiku model sorts each chat into a topic, such as bug fixes or planning, by
        its name and first messages; this uses a little of your plan's usage.
      </p>
      {#if paused}<p class="mt-1 text-xs">{paused}</p>{/if}
      {@render failed()}
    </figcaption>
    <Button
      size="sm"
      disabled={impossible || analytics.switchingTopics}
      onclick={() => analytics.setTopics(true)}>Group by topic</Button
    >
  </figure>
{:else}
  <ChartCard
    id="an-by-topic"
    title={TITLE}
    description="Rough, at API list prices; each chat counts under the kind of work it began with"
    empty={topics.rows.length === 0 ? 'No chats in this range.' : null}
  >
    <div class="@container">
      <table class="w-full border-collapse text-xs" aria-label={TITLE}>
        <thead class="text-muted-foreground">
          <tr>
            <th scope="col" class="pb-1 text-left font-normal">Topic</th>
            <td class="hidden @md:table-cell" aria-hidden="true"></td>
            <th scope="col" class="pb-1 pl-3 text-right @md:pl-4 font-normal whitespace-nowrap"
              >Est. cost</th
            >
            <th scope="col" class="pb-1 pl-3 text-right @md:pl-4 font-normal">Tokens</th>
            <th scope="col" class="pb-1 pl-3 text-right @md:pl-4 font-normal">Chats</th>
          </tr>
        </thead>
        <tbody>
          {#each topics.rows as r (r.topic)}
            <tr class="hover:bg-muted/50">
              <th
                scope="row"
                class="py-1 text-left font-normal @md:whitespace-nowrap {r.topic === null
                  ? 'text-muted-foreground'
                  : ''}">{nameOf(r)}</th
              >
              <td class="hidden w-full py-1 pl-4 @md:table-cell" aria-hidden="true">
                {#if max > 0 && r.costUsd}
                  <div
                    class="h-2.5 min-w-0.5 rounded-r"
                    style:width="{(r.costUsd / max) * 100}%"
                    style:background-color={r.topic === null ? 'var(--viz-other)' : 'var(--viz-s1)'}
                  ></div>
                {/if}
              </td>
              <td
                class="py-1 pl-3 text-right @md:pl-4 whitespace-nowrap tabular-nums"
                title={r.costUsd === null && unpriced.length
                  ? `Not priced: ${unpriced.join(', ')}`
                  : undefined}>{cost(r.costUsd)}</td
              >
              <td class="py-1 pl-3 text-right @md:pl-4 tabular-nums" title={full(r.tokens)}
                >{compact(r.tokens)}</td
              >
              <td class="py-1 pl-3 text-right @md:pl-4 tabular-nums">{full(r.chats)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#snippet table()}
      <DataTable
        caption="Cost, tokens and chats by topic"
        columns={['Topic', 'Est. cost', 'Tokens', 'Chats']}
        rows={topics.rows.map((r) => [nameOf(r), cost(r.costUsd), r.tokens, r.chats])}
      />
    {/snippet}
    {#snippet footer()}
      <div class="text-muted-foreground flex items-start gap-4 border-t pt-3 text-xs">
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            {#if topics.sorted < topics.total}
              <div
                class="bg-muted h-1.5 w-32 overflow-hidden rounded-full"
                role="progressbar"
                aria-label="Sorting chats"
                aria-valuemin={0}
                aria-valuemax={topics.total}
                aria-valuenow={topics.sorted}
              >
                <div
                  class="h-full rounded-full transition-[width]"
                  style:width="{(topics.sorted / topics.total) * 100}%"
                  style:background-color="var(--viz-s1)"
                ></div>
              </div>
            {/if}
            <span class="tabular-nums">{sortedText(topics)}</span>
          </div>
          {#if paused}<p class="text-foreground">{paused}</p>{/if}
          {#if topics.codex > 0}
            <p>Codex chats aren't sorted: their text isn't sent to Claude.</p>
          {/if}
          {@render failed()}
        </div>
        <button
          type="button"
          class="hover:text-foreground focus-visible:ring-ring/50 shrink-0 rounded px-1.5 outline-none hover:underline focus-visible:ring-2"
          disabled={analytics.switchingTopics}
          title="Stops the sorting. What is sorted is kept."
          onclick={() => analytics.setTopics(false)}>Turn off</button
        >
      </div>
    {/snippet}
  </ChartCard>
{/if}

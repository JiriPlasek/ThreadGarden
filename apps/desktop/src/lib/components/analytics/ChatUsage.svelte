<script lang="ts">
  import { useApp } from '#lib/state/context.js';
  import type { MachineAnalyticsChat } from '#lib/state/analytics.svelte.js';
  import { chatKey } from '#lib/state/refs.js';
  import { compact, full, usd } from './format';
  import { chatSignals, typicalCost } from './insights';

  let { chats, truncated }: { chats: readonly MachineAnalyticsChat[]; truncated: boolean } =
    $props();
  const { tabs } = useApp();
  const median = $derived(typicalCost(chats, truncated));
  const rows = $derived(chats.map((chat) => ({ chat, ...chatSignals(chat, median) })));
  const flagged = $derived(rows.filter((r) => r.repeated || r.highCost));
  let flaggedOnly = $state(false);
  let query = $state('');
  let order = $state<'costUsd' | 'tokens' | 'messages' | 'toolCalls'>('costUsd');
  let limit = $state(10);
  const filtered = $derived.by(() => {
    const term = query.trim().toLowerCase();
    return (flaggedOnly ? flagged : rows)
      .filter(
        ({ chat: c }) =>
          !term ||
          [c.title, c.machineName, c.projectName, c.runtime, c.topTool?.name].some((value) =>
            value?.toLowerCase().includes(term),
          ),
      )
      .sort(
        ({ chat: a }, { chat: b }) => (b[order] ?? -1) - (a[order] ?? -1) || b.tokens - a.tokens,
      );
  });
</script>

<section class="bg-background min-w-0 space-y-3 rounded-lg border p-4" aria-label="Usage by chat">
  <div class="flex flex-wrap items-start justify-between gap-2">
    <div>
      <h3 class="text-sm font-medium">Usage by chat</h3>
      <p class="text-muted-foreground text-xs">
        Open a chat to inspect its activity. Estimates use API list prices where available.
      </p>
    </div>
    <button
      type="button"
      class="hover:bg-muted aria-pressed:bg-muted rounded-md border px-2 py-1 text-xs disabled:opacity-50"
      aria-pressed={flaggedOnly}
      disabled={!flagged.length && !flaggedOnly}
      onclick={() => {
        flaggedOnly = !flaggedOnly;
        limit = 10;
      }}>Flagged only · {flagged.length}</button
    >
  </div>

  <div class="flex flex-wrap gap-2 text-xs">
    <input
      type="search"
      aria-label="Filter chat usage"
      placeholder="Find chat, project, agent or top tool"
      class="bg-background placeholder:text-muted-foreground h-8 min-w-0 flex-1 basis-44 rounded-md border px-2"
      bind:value={query}
      oninput={() => (limit = 10)}
    />
    <select
      aria-label="Sort chats by"
      bind:value={order}
      class="bg-background h-8 rounded-md border px-2"
      onchange={() => (limit = 10)}
    >
      <option value="costUsd">Highest cost</option>
      <option value="tokens">Most tokens</option>
      <option value="messages">Most messages</option>
      <option value="toolCalls">Most tool calls</option>
    </select>
  </div>
  {#if truncated}
    <p class="text-muted-foreground text-xs">
      Partial list. Machines with long histories prioritize costly, high-token and tool-heavy chats.
      Narrow the date range or choose a project to see more.
    </p>
  {/if}
  {#if flagged.length}
    <details class="text-muted-foreground text-xs">
      <summary class="cursor-pointer">How chats are flagged</summary>
      <p class="mt-1">
        Possible loops have at least 20 calls to one tool, at least 80% of all calls and at least 10
        per user message. This can also be normal batch work. {#if median !== null}High cost means
          at least $1 and four times the median estimate of {usd(median)} among priced chats.{/if}
      </p>
    </details>
  {/if}

  {#if filtered.length}
    <div class="max-h-96 overflow-auto [scrollbar-width:thin]">
      <table class="w-full text-right text-xs tabular-nums">
        <caption class="sr-only">Chats ranked by usage</caption>
        <thead class="bg-background text-muted-foreground sticky top-0">
          <tr>
            <th class="pb-2 text-left font-medium">Chat</th>
            <th class="px-2 pb-2 font-medium">Messages</th>
            <th class="px-2 pb-2 font-medium whitespace-nowrap">Tool calls</th>
            <th class="px-2 pb-2 font-medium">Tokens</th>
            <th class="pb-2 pl-2 font-medium whitespace-nowrap">Est. cost</th>
          </tr>
        </thead>
        <tbody>
          {#each filtered.slice(0, limit) as { chat: c, highCost, repeated } (chatKey(c))}
            <tr class="hover:bg-muted/40 border-t">
              <td class="min-w-36 py-2 text-left">
                <button
                  type="button"
                  class="block max-w-[min(30rem,45vw)] truncate text-left font-medium underline-offset-2 hover:underline"
                  title={c.title || c.sessionId}
                  onclick={() => tabs.openTab({ machineId: c.machineId, sessionId: c.sessionId })}
                  >{c.title || 'Untitled chat'}</button
                >
                <div class="text-muted-foreground mt-0.5 text-[0.6875rem] break-words">
                  {c.runtime === 'codex' ? 'Codex' : 'Claude'} · {c.projectName} · {c.machineName}
                </div>
                {#if repeated && c.topTool}
                  <div
                    class="mt-1 text-[0.6875rem] font-medium break-all text-amber-800 dark:text-amber-300"
                  >
                    Possible loop · {full(c.topTool.calls)}
                    {c.topTool.name} calls
                  </div>
                {/if}
              </td>
              <td class="px-2">{full(c.messages)}</td>
              <td
                class="px-2"
                title={c.topTool ? c.topTool.name + ' × ' + full(c.topTool.calls) : ''}
                >{full(c.toolCalls)}</td
              >
              <td
                class="px-2"
                title={full(c.tokens) + ' total · ' + full(c.outputTokens) + ' output'}
                >{compact(c.tokens)}</td
              >
              <td class="pl-2 whitespace-nowrap">
                {c.costUsd === null ? '—' : usd(c.costUsd)}
                {#if highCost}<div class="text-[0.6875rem] text-amber-800 dark:text-amber-300">
                    High cost
                  </div>{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if limit < filtered.length}
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground text-xs hover:underline"
        onclick={() => (limit += 25)}
      >
        Show more · {full(limit)} of {full(filtered.length)}
      </button>
    {/if}
  {:else}
    <p class="text-muted-foreground py-3 text-center text-xs">No matching chats.</p>
  {/if}
</section>

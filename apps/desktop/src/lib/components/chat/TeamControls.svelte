<script lang="ts">
  import SquareIcon from '@lucide/svelte/icons/square';
  import { DEFAULT_GOAL_TURNS } from '@threadgarden/protocol';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import { volumeTitle } from '#lib/components/layout/chat-info.js';
  import { agentNameOf, type Runtime } from '#lib/runtime.js';
  import type { AgentTeam } from '#lib/state/agent-team.svelte.js';
  import type { ChatState } from '#lib/state/chats.svelte.js';
  import { estimateText, estimateTitle, tokens, usd } from './format';
  import { useScope } from '#lib/state/context.js';
  import { modelChoices } from './model-choices.js';

  const { chats } = useScope();
  let {
    expanded = $bindable(false),
    choices,
    readOnly,
    smart,
    goals,
    team,
    claude,
    codex,
    active,
    enabled,
    locked,
    stop,
  }: {
    expanded?: boolean;
    choices: boolean;
    readOnly: boolean;
    smart: boolean;
    goals: boolean;
    team: AgentTeam;
    claude: ChatState;
    codex: ChatState;
    active: Runtime;
    enabled: boolean;
    locked: boolean;
    stop: (agent?: Runtime) => void;
  } = $props();

  const running = $derived(team.status.running);
  const selected = $derived(enabled && team.mode !== 'solo');
  const agents = $derived([
    {
      runtime: 'claude',
      chat: claude,
      accent: 'text-orange-800 dark:text-orange-300',
    },
    {
      runtime: 'codex',
      chat: codex,
      accent: 'text-teal-800 dark:text-teal-300',
    },
  ] as const);
  let problem = $state('');
  $effect(() => {
    if (readOnly || (!selected && !running)) return;
    for (const { chat } of agents) {
      if (chat.loaded && !chat.models && (chat.ownedLive || choices))
        void chats.loadModels(chat.sessionId).catch((error: unknown) => {
          problem = error instanceof Error ? error.message : String(error);
        });
    }
  });
  const change =
    (chat: ChatState, field: 'model' | 'effort', previous: string) =>
    async (e: Event & { currentTarget: HTMLSelectElement }) => {
      const select = e.currentTarget;
      if (!select.value) {
        select.value = previous;
        return;
      }
      problem = '';
      try {
        const apply = field === 'model' ? chats.setModel : chats.setEffort;
        await apply(chat.sessionId, select.value);
      } catch (error) {
        select.value = previous;
        problem = error instanceof Error ? error.message : String(error);
      }
    };
  const control = 'bg-background min-h-7 min-w-0 rounded-md border px-1.5 text-xs';
  const stopClass =
    'hover:bg-destructive/10 text-destructive inline-flex min-h-7 items-center gap-1 rounded-md border px-1.5 disabled:opacity-50';
</script>

<section class="grid max-h-[42vh] min-w-0 gap-1 overflow-y-auto text-xs" aria-label="Agent team">
  <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
    {#if running}
      <span class="font-medium" role="status"
        >{team.status.goal === 'verifying'
          ? 'Verifying goal'
          : team.status.goal
            ? 'Shared goal'
            : 'Team'}{team.status.round ? ` · Round ${team.status.round}` : ''}</span
      >
      <button type="button" class={stopClass} disabled={team.stopping} onclick={() => stop()}>
        <SquareIcon class="size-3 fill-current" aria-hidden="true" /> Stop all
      </button>
    {:else if enabled}
      <label class="flex min-w-0 items-center gap-1.5">
        Team
        <select class={control} disabled={locked} bind:value={team.mode}>
          <option value="solo">{agentNameOf(active)} only</option>
          {#if smart}<option value="smart">Smart split</option>{/if}
          <option value="both">Both answer</option>
          <option value="mentions">By @mention</option>
          <option value="delegate">{agentNameOf(active)} leads</option>
        </select>
      </label>
    {/if}
    {#if selected || running}
      {#if !expanded && !running}
        {#each agents as agent (agent.runtime)}
          {@const options = modelChoices(agent.chat, agent.runtime === 'codex')}
          <span class="inline-flex min-w-0 items-center gap-1 {agent.accent}">
            <ProviderIcon codex={agent.runtime === 'codex'} decorative />
            {agentNameOf(agent.runtime)}
            {#if agent.chat.pendingRequests.length}
              <span class="text-needs-you-700 dark:text-needs-you-300">Needs you</span>
            {:else if agent.chat.status === 'working'}
              <span class="text-working-600 dark:text-working-400">Working</span>
            {:else}
              <span class="text-muted-foreground max-w-32 truncate"
                >{options.modelOptions.find((o) => o.value === options.shownModel)?.label ??
                  options.shownModel ??
                  ''}</span
              >
            {/if}
          </span>
        {/each}
      {/if}
      <button
        type="button"
        class="ml-auto rounded-md px-2 py-1 hover:bg-muted"
        aria-expanded={expanded}
        onclick={() => (expanded = !expanded)}
        >Team settings <span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span></button
      >
    {/if}
    {#if expanded && selected && !running}
      <details class="min-w-0 flex-1 basis-32 open:basis-full">
        <summary class="hover:bg-muted min-h-7 cursor-pointer rounded-md px-1 py-1.5 font-medium">
          Roles{team.mode === 'smart' || team.mode === 'mentions'
            ? ''
            : ` · ${team.rounds} round${team.rounds === 1 ? '' : 's'} max`}
        </summary>
        <fieldset
          class="mt-1 grid max-h-[34vh] gap-2 overflow-auto rounded-md border p-2"
          disabled={locked}
        >
          {#if goals}
            <label
              >Goal turn budget
              <select class={control} bind:value={team.goalTurns}>
                {#each [4, 10, 20, 40, 60, 100] as n (n)}
                  <option value={n}
                    >{n} turns total{n === DEFAULT_GOAL_TURNS ? ' (default)' : ''}</option
                  >
                {/each}
              </select>
            </label>
          {/if}
          {#if team.mode !== 'smart' && team.mode !== 'mentions'}
            <label class="flex flex-wrap items-center gap-2">
              Max rounds
              <select class={control} bind:value={team.rounds}>
                {#each Array.from({ length: 10 }, (_, i) => i + 1) as n (n)}
                  <option value={n}>{n}</option>
                {/each}
              </select>
            </label>
            <p class="text-muted-foreground">
              Agents can ask each other for help. Each gets up to one turn per round. Only one edits
              at a time.
            </p>
          {/if}
          <label class="grid gap-1"
            >Claude role
            <textarea
              rows="2"
              maxlength="500"
              class="{control} p-1.5"
              placeholder="Use repository instructions"
              bind:value={team.claudeRole}></textarea>
          </label>
          <label class="grid gap-1"
            >Codex role
            <textarea
              rows="2"
              maxlength="500"
              class="{control} p-1.5"
              placeholder="Use repository instructions"
              bind:value={team.codexRole}></textarea>
          </label>
        </fieldset>
      </details>
    {/if}
  </div>
  {#if (expanded && selected) || running}
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      {#each agents as agent (agent.runtime)}
        {@const name = agentNameOf(agent.runtime)}
        {@const current =
          team.status.parallel?.includes(agent.runtime) ?? team.status.current === agent.runtime}
        {@const stopped = team.status.stopped?.includes(agent.runtime)}
        {@const options = modelChoices(agent.chat, agent.runtime === 'codex')}
        {@const disabled =
          locked ||
          readOnly ||
          !agent.chat.loaded ||
          !!agent.chat.summary?.external ||
          (!choices && !agent.chat.ownedLive)}
        {@const header = agent.chat.header}
        {@const summary = agent.chat.summary}
        <div class="flex flex-wrap items-center gap-1">
          <span class="inline-flex items-center gap-1 font-medium {agent.accent}">
            <ProviderIcon codex={agent.runtime === 'codex'} decorative />
            {name}
          </span>
          {#if expanded}
            <select
              class="{control} max-w-44"
              aria-label="{name} model"
              disabled={disabled || !options.modelOptions.length}
              value={options.shownModel ?? ''}
              onchange={change(agent.chat, 'model', options.shownModel ?? '')}
            >
              {#if !options.shownModel}<option disabled value="">Model</option>{/if}
              {#each options.modelOptions as o (o.value)}<option value={o.value}>{o.label}</option
                >{/each}
            </select>
            <select
              class="{control} max-w-44"
              aria-label="{name} effort"
              disabled={disabled || !options.effortOptions.length}
              value={header.effort ?? ''}
              onchange={change(agent.chat, 'effort', header.effort ?? '')}
            >
              {#if !header.effort}<option disabled value="">{options.noEffortLabel}</option>{/if}
              {#each options.effortOptions as o (o.value)}<option value={o.value}>{o.label}</option
                >{/each}
            </select>
          {/if}
          {#if stopped}
            <span class="text-muted-foreground">Stopped</span>
          {:else if current || agent.chat.status === 'working' || agent.chat.pendingRequests.length}
            <span class="inline-flex items-center gap-1">
              <span
                class="size-1.5 rounded-full bg-current motion-safe:animate-pulse {agent.accent}"
              ></span>
              {agent.chat.pendingRequests.length ? 'Needs you' : 'Working'}
            </span>
          {:else}
            <span class="text-muted-foreground">Idle</span>
          {/if}
          {#if expanded}
            {#if summary?.totalTokens !== undefined}
              <span class="text-muted-foreground" title={volumeTitle(summary.totalTokens)}
                >{tokens(summary.totalTokens)} tokens</span
              >
            {/if}
            {#if header.auth?.kind === 'apiKey' && header.costUsd !== undefined}
              <span title="Session cost (API billing)">{usd(header.costUsd)}</span>
            {:else if summary?.estimatedCost}
              <span title={estimateTitle(summary.estimatedCost.unpricedModels)}
                >{estimateText(summary.estimatedCost.usd)}</span
              >
            {/if}
          {/if}
          {#if running && !stopped}
            <button
              type="button"
              class={stopClass}
              aria-label="Stop {name}"
              title="Stop {name} for this run"
              disabled={team.stopping}
              onclick={() => stop(agent.runtime)}
            >
              <SquareIcon class="size-3 fill-current" aria-hidden="true" /> Stop
            </button>
          {/if}
        </div>
      {/each}
    </div>
    {#if expanded && selected && !running}
      <p class="text-muted-foreground">
        {#if team.mode === 'smart'}
          {agentNameOf(active)} plans first. Both can work in parallel on separate files, otherwise the
          planner works alone. File boundaries rely on both agents following instructions.
        {:else if team.mode === 'mentions'}
          Start with @Claude, @Codex or @both. Without a mention, only {agentNameOf(active)} answers.
        {:else if team.mode === 'delegate'}
          {agentNameOf(active)} starts and can ask the other agent for help.
        {:else}
          Both answer in turn, starting with {agentNameOf(active)}.
        {/if}
        {#if goals}
          Start with /goal to alternate until both agree or progress stalls. Budget: {team.goalTurns}
          turns across both accounts.
        {/if}
      </p>
    {/if}
  {/if}
  {#if expanded && running}<p class="text-muted-foreground">
      Model and effort changes apply from each agent's next turn.
    </p>{/if}
  {#if !running && team.status.goal}
    <p role="status">Shared goal {team.status.goal}</p>
  {/if}
  {#if problem}<p class="text-destructive" role="alert">{problem}</p>{/if}
  {#if team.problem || team.status.error}
    <p class="text-destructive" role="alert">{team.problem || team.status.error}</p>
  {/if}
</section>

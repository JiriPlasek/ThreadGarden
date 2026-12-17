<script lang="ts">
  import { DEFAULT_GOAL_TURNS, PERMISSION_MODE_OPTIONS } from '@threadgarden/protocol';
  import BypassPermissionsDialog from '#lib/components/BypassPermissionsDialog.svelte';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import { modelLabel } from '#lib/format/model.js';
  import { agentNameOf, type Runtime } from '#lib/runtime.js';
  import type { ModelChoice } from '#lib/state/interaction.svelte.js';
  import { effortLevels, pickedModel, teamSetup, type AgentPick } from './team-setup.svelte.js';

  /**
   * New chat's Claude + Codex team (spec 2026-12-16): team mode, who starts,
   * each agent's model, effort and permission mode, and the chat's Team
   * settings (rounds, goal budget, roles), folded. Edits `teamSetup`, which
   * New chat keeps between opens.
   */
  let {
    claudeRows,
    codexRows,
    smart,
    goals,
  }: {
    claudeRows: ModelChoice[];
    codexRows: ModelChoice[];
    smart: boolean;
    goals: boolean;
  } = $props();

  const setup = teamSetup;
  let expanded = $state(false);
  let confirmFor = $state<Runtime | null>(null);
  let confirmOpen = $state(false);
  const leadName = $derived(agentNameOf(setup.lead));

  $effect(() => {
    if (!smart && setup.mode === 'smart') setup.mode = 'both';
  });

  const shownModel = pickedModel;
  const efforts = effortLevels;

  const agents = $derived([
    { runtime: 'claude' as const, rows: claudeRows },
    { runtime: 'codex' as const, rows: codexRows },
  ]);
  const modesFor = (runtime: Runtime) =>
    runtime === 'codex'
      ? PERMISSION_MODE_OPTIONS.map((m) =>
          m.value === 'bypassPermissions' ? { ...m, label: "Don't ask permissions" } : m,
        )
      : PERMISSION_MODE_OPTIONS;

  const update = (runtime: Runtime, patch: Partial<AgentPick>): void => {
    setup[runtime] = { ...setup[runtime], ...patch };
  };
  const chooseModel = (runtime: Runtime, rows: ModelChoice[], value: string): void => {
    const pick = { ...setup[runtime], model: value };
    // An effort the new model lacks falls back to its default.
    update(runtime, {
      model: value,
      ...(efforts(rows, pick).includes(pick.effort) ? {} : { effort: '' }),
    });
  };
  const chooseMode = (runtime: Runtime, e: Event & { currentTarget: HTMLSelectElement }) => {
    const value = e.currentTarget.value;
    e.currentTarget.value = setup[runtime].permissionMode;
    if (value === 'bypassPermissions' && setup[runtime].permissionMode !== value) {
      confirmFor = runtime;
      confirmOpen = true;
    } else update(runtime, { permissionMode: value });
  };

  const control = 'bg-background h-8 min-w-0 rounded-md border px-2 text-sm';
</script>

<div class="grid gap-2 text-xs">
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
    <label class="flex min-w-0 items-center gap-2">
      <span class="text-muted-foreground">Team mode</span>
      <select id="new-chat-team-mode" class={control} bind:value={setup.mode}>
        {#if smart}<option value="smart">Smart split</option>{/if}
        <option value="both">Both answer</option>
        <option value="mentions">By @mention</option>
        <option value="delegate">{leadName} leads</option>
      </select>
    </label>
    <label class="flex min-w-0 items-center gap-2">
      <span class="text-muted-foreground">Starts</span>
      <select id="new-chat-team-lead" class={control} bind:value={setup.lead}>
        <option value="claude">Claude</option>
        <option value="codex">Codex</option>
      </select>
    </label>
  </div>

  {#each agents as agent (agent.runtime)}
    {@const name = agentNameOf(agent.runtime)}
    {@const pick = setup[agent.runtime]}
    {@const levels = efforts(agent.rows, pick)}
    <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span class="inline-flex w-16 shrink-0 items-center gap-1 font-medium">
        <ProviderIcon codex={agent.runtime === 'codex'} decorative />
        {name}
      </span>
      <select
        id="new-chat-team-{agent.runtime}-model"
        aria-label="{name} model"
        class="{control} max-w-44 flex-1"
        disabled={!agent.rows.length}
        value={shownModel(agent.rows, pick)}
        onchange={(e) => chooseModel(agent.runtime, agent.rows, e.currentTarget.value)}
      >
        {#if !agent.rows.length}<option value="">{name}'s default</option>{/if}
        {#each agent.rows as m (m.value)}
          <option value={m.value} title={m.description}
            >{modelLabel(m.displayName || m.value)}</option
          >
        {/each}
      </select>
      <select
        id="new-chat-team-{agent.runtime}-effort"
        aria-label="{name} effort"
        class="{control} max-w-32"
        disabled={!levels.length}
        value={levels.includes(pick.effort) ? pick.effort : ''}
        onchange={(e) => update(agent.runtime, { effort: e.currentTarget.value })}
      >
        <option value="">Default effort</option>
        {#each levels as level (level)}<option value={level}>{level}</option>{/each}
      </select>
      <select
        id="new-chat-team-{agent.runtime}-mode"
        aria-label="{name} permission mode"
        class="{control} max-w-44"
        value={pick.permissionMode}
        onchange={(e) => chooseMode(agent.runtime, e)}
      >
        {#each modesFor(agent.runtime) as m (m.value)}
          <option value={m.value}>{m.label}</option>
        {/each}
      </select>
    </div>
  {/each}

  <div>
    <button
      type="button"
      class="hover:bg-muted min-h-7 rounded-md px-1 py-1.5 font-medium"
      aria-expanded={expanded}
      aria-controls="new-chat-team-settings"
      onclick={() => (expanded = !expanded)}
      >Team settings{setup.mode === 'smart' || setup.mode === 'mentions'
        ? ''
        : ` · ${setup.rounds} round${setup.rounds === 1 ? '' : 's'} max`}
      <span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span></button
    >
    {#if expanded}
      <fieldset
        id="new-chat-team-settings"
        class="mt-1 grid max-h-[34vh] gap-2 overflow-auto rounded-md border p-2"
      >
        {#if setup.mode !== 'smart' && setup.mode !== 'mentions'}
          <label class="flex flex-wrap items-center gap-2"
            >Max rounds
            <select class={control} bind:value={setup.rounds}>
              {#each Array.from({ length: 10 }, (_, i) => i + 1) as n (n)}
                <option value={n}>{n}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if goals}
          <label class="flex flex-wrap items-center gap-2"
            >Goal turn budget
            <select class={control} bind:value={setup.goalTurns}>
              {#each [4, 10, 20, 40, 60, 100] as n (n)}
                <option value={n}
                  >{n} turns total{n === DEFAULT_GOAL_TURNS ? ' (default)' : ''}</option
                >
              {/each}
            </select>
          </label>
        {/if}
        <label class="grid gap-1"
          >Claude role
          <textarea
            rows="2"
            maxlength="500"
            class="{control} h-auto p-1.5"
            placeholder="Use repository instructions"
            bind:value={setup.claudeRole}></textarea>
        </label>
        <label class="grid gap-1"
          >Codex role
          <textarea
            rows="2"
            maxlength="500"
            class="{control} h-auto p-1.5"
            placeholder="Use repository instructions"
            bind:value={setup.codexRole}></textarea>
        </label>
        <p class="text-muted-foreground">
          {#if setup.mode === 'smart'}
            {leadName} plans first. Both can work in parallel on separate files.
          {:else if setup.mode === 'mentions'}
            Start with @Claude, @Codex or @both. Without a mention, only {leadName} answers.
          {:else if setup.mode === 'delegate'}
            {leadName} starts and can ask the other agent for help.
          {:else}
            Both answer in turn, starting with {leadName}.
          {/if}
          {#if goals}Start with /goal to alternate until both agree or progress stalls.{/if}
        </p>
      </fieldset>
    {/if}
  </div>
</div>

<BypassPermissionsDialog
  agentName={agentNameOf(confirmFor ?? 'claude')}
  bind:open={confirmOpen}
  onConfirm={() => {
    if (confirmFor) update(confirmFor, { permissionMode: 'bypassPermissions' });
  }}
/>

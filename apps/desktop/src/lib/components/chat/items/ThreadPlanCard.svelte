<script lang="ts">
  import {
    PERMISSION_MODE_OPTIONS,
    ThreadAgentSchema,
    ThreadPlanSchema,
    ThreadProposalSchema,
    type ThreadPlan,
  } from '@threadgarden/protocol';
  import { untrack } from 'svelte';
  import BypassPermissionsDialog from '#lib/components/BypassPermissionsDialog.svelte';
  import { agentNameOf } from '#lib/runtime.js';
  import { chatActions } from '../context';
  import RequestSettled from './RequestSettled.svelte';
  import type { RequestItem } from './requests';

  let { item }: { item: RequestItem } = $props();

  const actions = chatActions();
  const proposal = $derived(ThreadProposalSchema.safeParse(item.input).data);
  const editable = $derived(actions.requests?.canApproveThreads === true);
  // Only keep choices. Always take title and task verbatim from the current proposal.
  const fresh = () => ({
    choices:
      proposal?.threads.map(({ agent, effort }) => ({
        selected: true,
        agent,
        effort: effort && proposal?.effortLevels?.[agent]?.includes(effort) ? effort : '',
      })) ?? [],
    mode: 'auto' as ThreadPlan['permissionMode'],
    feedbackOpen: false,
    feedback: '',
    busy: false,
    error: '',
  });
  const kept = untrack(() =>
    item.state === 'pending' && editable && proposal
      ? actions.requests?.draft(item.requestId, fresh)
      : undefined,
  );
  const own = $state(kept ? null : fresh());
  const draft = (kept ?? own)!;
  const resetBypass = () => {
    if (draft.mode === 'bypassPermissions') draft.mode = 'auto';
  };
  const threads = $derived(
    proposal?.threads.flatMap(({ title, task }, i) => {
      const choice = draft.choices[i];
      if (!choice?.selected) return [];
      const { agent, effort } = choice;
      const offered = proposal?.effortLevels?.[agent];
      return [{ title, task, agent, ...(effort && offered?.includes(effort) ? { effort } : {}) }];
    }) ?? [],
  );
  const valid = $derived(
    threads.length > 0 && threads.every(({ agent }) => proposal?.unavailable[agent] === undefined),
  );
  const agents = $derived(
    ThreadAgentSchema.options
      .filter((agent) => threads.some((row) => row.agent === agent))
      .map(agentNameOf)
      .join(' and '),
  );
  let confirmBypass = $state(false);
  const busy = $derived(draft.busy);
  let feedbackInput = $state<HTMLTextAreaElement | null>(null);

  const pick = (select: HTMLSelectElement) => {
    const mode = select.value;
    if (mode === 'bypassPermissions') {
      select.value = draft.mode;
      confirmBypass = true;
    } else if (mode === 'auto' || mode === 'acceptEdits' || mode === 'default') draft.mode = mode;
  };

  const answer = async (action: 'start' | 'decline' | 'changes') => {
    const requests = actions.requests;
    if (busy || !requests?.canApproveThreads || item.state !== 'pending') return;
    const reason = draft.feedback.trim();
    if (action === 'changes' && !reason) return;
    const parsed = ThreadPlanSchema.safeParse({ threads, permissionMode: draft.mode });
    if (action === 'start' && (!valid || !parsed.success || confirmBypass)) return;
    draft.busy = true;
    draft.error = '';
    try {
      await requests.respond({
        requestId: item.requestId,
        ...(action === 'start'
          ? { decision: 'allow', updatedInput: parsed.data }
          : { decision: 'deny', ...(action === 'changes' && { reason }) }),
      });
    } catch (e) {
      draft.error = e instanceof Error ? e.message : String(e);
      draft.busy = false;
    }
  };

  const control =
    'bg-background inline-flex min-h-9 items-center rounded-md border px-2.5 py-1 text-xs font-medium disabled:opacity-50';
  const primary = 'bg-needs-you-500 text-needs-you-950 border-needs-you-600 hover:bg-needs-you-400';
</script>

{#if item.state !== 'pending'}
  <RequestSettled {item} />
{:else}
  <section
    role="group"
    aria-label="Thread plan"
    data-request-id={item.requestId}
    class="grid min-w-0 gap-2 rounded-lg border border-needs-you-500/60 bg-needs-you-500/5 p-3 text-xs"
  >
    <h3 class="font-medium text-sm">Review thread plan</h3>
    {#if proposal}
      <p>
        Each selected thread uses its own chat and Git worktree. Starting permits dependency
        installation and commits on its branch.
      </p>
      {#if proposal.uncommitted}
        <p class="font-medium text-needs-you-900 dark:text-needs-you-200">
          Uncommitted changes won’t be included.
        </p>
      {/if}
      {#if proposal.copies.length}
        <details>
          <summary class="cursor-pointer pointer-coarse:min-h-11"
            >Copied files ({proposal.copies.length})</summary
          >
          <ul class="pl-4 font-mono break-all">
            {#each proposal.copies as file, i (i)}<li>{file}</li>{/each}
          </ul>
        </details>
      {/if}
      {#each Object.values(proposal.unavailable) as why, i (i)}
        <p class="text-destructive break-words">{why}</p>
      {/each}
      <ol class="divide-y rounded-md border bg-background/70">
        {#each proposal.threads as row, i (i)}
          {@const choice = draft.choices[i]}
          <li class="p-2">
            {#if choice}
              {@const levels = proposal.effortLevels?.[choice.agent] ?? []}
              {@const disabled = !editable || busy || !choice.selected}
              <div class="flex flex-wrap items-center justify-between gap-2">
                <label class="flex min-w-0 flex-[1_1_10rem] items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    data-autofocus={i === 0 || undefined}
                    disabled={!editable || busy}
                    bind:checked={choice.selected}
                    onchange={resetBypass}
                  />
                  <span class="min-w-0 [overflow-wrap:anywhere]">{row.title}</span>
                </label>
                <div class="flex min-w-0 flex-wrap items-center gap-2">
                  <select
                    aria-label="Agent for thread {i + 1}"
                    class="{control} max-w-full pointer-coarse:min-h-11"
                    {disabled}
                    bind:value={choice.agent}
                    onchange={() => {
                      choice.effort = '';
                      resetBypass();
                    }}
                  >
                    {#each ThreadAgentSchema.options as agent (agent)}
                      <option value={agent} disabled={proposal.unavailable[agent] !== undefined}
                        >{agentNameOf(agent)}</option
                      >
                    {/each}
                  </select>
                  {#if levels.length}
                    <select
                      aria-label="Effort for thread {i + 1}"
                      class="{control} max-w-full pointer-coarse:min-h-11"
                      {disabled}
                      value={levels.includes(choice.effort) ? choice.effort : ''}
                      onchange={(e) => {
                        choice.effort = e.currentTarget.value;
                        resetBypass();
                      }}
                    >
                      <option value="">Default effort</option>
                      {#each levels as level (level)}
                        <option value={level}>{level}</option>
                      {/each}
                    </select>
                  {/if}
                </div>
              </div>
            {/if}
            <details class="ml-5 mt-1">
              <summary class="text-muted-foreground cursor-pointer pointer-coarse:min-h-11"
                >Show task</summary
              >
              <p class="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{row.task}</p>
            </details>
          </li>
        {/each}
      </ol>
      {#if editable}
        <label class="flex flex-wrap items-center justify-between gap-1">
          Permissions for all threads
          <select
            class={control}
            disabled={busy}
            value={draft.mode}
            onchange={(e) => pick(e.currentTarget)}
          >
            {#each PERMISSION_MODE_OPTIONS.filter((m) => m.value !== 'plan') as mode (mode.value)}
              <option value={mode.value} disabled={mode.value === 'bypassPermissions' && !valid}
                >{mode.label}</option
              >
            {/each}
          </select>
        </label>
        {#if draft.mode === 'auto'}
          <p class="text-muted-foreground">Claude uses Accept edits if Auto is unavailable.</p>
        {:else if draft.mode === 'bypassPermissions'}
          <p class="text-destructive">
            Changing a task selection, agent or effort resets bypass to Auto.
          </p>
        {/if}
      {/if}
    {:else}
      <p role="alert">This thread plan is incomplete or invalid.</p>
    {/if}
    {#if !editable}
      <p class="text-muted-foreground">Connect to the machine with Threads support to answer.</p>
    {:else if !proposal}
      <button type="button" class={control} disabled={busy} onclick={() => answer('decline')}
        >Decline</button
      >
    {:else if draft.feedbackOpen}
      <textarea
        bind:this={feedbackInput}
        bind:value={draft.feedback}
        rows="2"
        class="bg-background w-full resize-y rounded-md border px-2 py-1"
        aria-label="Changes to the plan"
        placeholder="What should change?"
        disabled={busy}></textarea>
      <div class="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          class={control}
          disabled={busy}
          onclick={() => (draft.feedbackOpen = false)}>Back</button
        >
        <button
          type="button"
          class="{control} {primary}"
          disabled={busy || !draft.feedback.trim()}
          onclick={() => answer('changes')}>Send feedback</button
        >
      </div>
    {:else}
      <div class="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          class={control}
          disabled={busy}
          onclick={() => {
            draft.feedbackOpen = true;
            queueMicrotask(() => feedbackInput?.focus());
          }}>Ask for changes</button
        >
        <button
          type="button"
          class="{control} {primary}"
          disabled={busy || !valid}
          onclick={() => answer('start')}
        >
          Start {threads.length}
          {threads.length === 1 ? 'thread' : 'threads'}
        </button>
      </div>
    {/if}
    {#if draft.error}<p class="text-destructive" role="alert">{draft.error}</p>{/if}
  </section>
  {#if editable && confirmBypass}
    <BypassPermissionsDialog
      bind:open={confirmBypass}
      agentName={agents}
      onConfirm={() => {
        draft.mode = 'bypassPermissions';
      }}
    />
  {/if}
{/if}

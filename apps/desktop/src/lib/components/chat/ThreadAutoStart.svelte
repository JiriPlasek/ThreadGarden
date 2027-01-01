<script lang="ts">
  import WorkflowIcon from '@lucide/svelte/icons/workflow';
  import { ThreadAgentSchema, type Result, type ThreadEfforts } from '@threadgarden/protocol';
  import { agentNameOf } from '#lib/runtime.js';
  import { useScope } from '#lib/state/context.js';
  import ConfirmDialog from '../ConfirmDialog.svelte';

  let { sessionId, revision, enabled }: { sessionId: string; revision: string; enabled: boolean } =
    $props();
  const { api } = useScope();
  let confirming = $state(false);
  let saving = $state(false);
  let error = $state('');
  let levels = $state.raw<Result<'chatThreads.effortLevels'> | null>();
  let choices = $state({ claude: '', codex: '' });

  export const confirm = () => {
    if (!enabled) confirming = true;
  };

  // Only probe the coordinator’s machine while its confirmation is open.
  $effect(() => {
    if (!confirming) return;
    let active = true;
    choices = { claude: '', codex: '' };
    levels = undefined;
    void api.request('chatThreads.effortLevels', { sessionId }).then(
      (result) => {
        if (active) levels = result;
      },
      () => {
        if (active) levels = null;
      },
    );
    return () => {
      active = false;
    };
  });

  const enable = async () => {
    const efforts: ThreadEfforts = {};
    for (const agent of ThreadAgentSchema.options) {
      const choice = choices[agent];
      if (choice && levels?.[agent].includes(choice)) efforts[agent] = choice;
    }
    saving = true;
    try {
      await api.request('chatThreads.setAutoStart', {
        sessionId,
        revision,
        enabled: true,
        ...(Object.keys(efforts).length && { efforts }),
      });
    } finally {
      saving = false;
    }
  };

  const disable = async () => {
    if (saving) return;
    saving = true;
    error = '';
    try {
      await api.request('chatThreads.setAutoStart', { sessionId, revision, enabled: false });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      saving = false;
    }
  };
</script>

{#if enabled}
  <button
    type="button"
    class="bg-accent text-link hover:bg-muted inline-flex min-h-6 max-w-full items-center gap-1.5 rounded border px-1.5 text-xs font-medium disabled:opacity-60"
    aria-label="Turn off automatic threads"
    title="Ask before starting new threads in this chat"
    disabled={saving}
    onclick={disable}
  >
    <WorkflowIcon class="size-3.5 shrink-0" aria-hidden="true" />
    Automatic threads on
    <span class="underline underline-offset-2">Turn off</span>
  </button>
  {#if error}
    <span class="text-destructive min-w-0 text-xs [overflow-wrap:anywhere]" role="alert"
      >{error}</span
    >
  {/if}
{:else}
  <ConfirmDialog
    bind:open={confirming}
    title="Allow automatic threads in this chat?"
    description="Allow this chat to start threads without plan approval until you turn this off or the chat pauses or ends."
    confirmLabel="Allow automatic threads"
    onConfirm={enable}
  >
    <ul class="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
      <li>
        Each Claude or Codex thread counts toward usage and can install dependencies and commit to
        its own branch.
      </li>
      <li>Tool permissions start on Auto. Claude uses Accept edits if Auto is unavailable.</li>
      <li>Threadgarden won’t copy extra ignored files into the worktrees.</li>
      <li>
        The coordinator can override your effort defaults by requesting a supported level for a
        thread.
      </li>
    </ul>
    {#if levels === undefined}
      <p class="text-muted-foreground text-xs" role="status">
        Checking effort levels. You can continue without setting defaults.
      </p>
    {:else if levels === null}
      <p class="text-muted-foreground text-xs" role="status">
        Couldn’t load effort levels. You can continue without setting defaults.
      </p>
    {:else}
      {#each ThreadAgentSchema.options as agent (agent)}
        {#if levels[agent].length}
          <label class="flex min-w-0 items-center justify-between gap-2 text-sm">
            {agentNameOf(agent)} effort
            <select
              class="bg-background min-h-9 min-w-0 max-w-[55%] rounded-md border px-2 text-sm"
              disabled={saving}
              bind:value={choices[agent]}
            >
              <option value="">Default</option>
              {#each levels[agent] as level (level)}
                <option value={level}>{level}</option>
              {/each}
            </select>
          </label>
        {/if}
      {/each}
    {/if}
  </ConfirmDialog>
{/if}

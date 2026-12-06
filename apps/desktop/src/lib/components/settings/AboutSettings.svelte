<script lang="ts">
  import { panelHeadingClass } from '#lib/settings/classes.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * Settings → About: read-only facts about this PC (spec §6.3): where Claude
   * Code and Codex were found, whether external sessions show, and the
   * history indexing progress. Desktop only.
   */
  const { interaction, connection } = useApp();

  const status = $derived(interaction.status);
  const indexing = $derived(connection.indexing ?? status?.indexing ?? null);
</script>

<section class="grid gap-1 text-xs" aria-labelledby="settings-about">
  <h3 id="settings-about" class="{panelHeadingClass} mb-2">About</h3>
  {#if !status}
    <p class="text-muted-foreground">Checking…</p>
  {:else}
    {#if status.claude.found}
      <p>
        Claude Code: <span class="font-mono">{status.claude.path ?? 'found'}</span>
        {#if status.claude.version}<span class="text-muted-foreground"
            >version {status.claude.version}</span
          >{/if}
      </p>
    {:else}
      <p class="text-destructive">
        Claude Code was not found{status.claude.problem ? `: ${status.claude.problem}` : '.'}
      </p>
    {/if}
    {#if status.codex}
      <p class={status.codex.found ? '' : 'text-muted-foreground'}>
        Codex: {status.codex.found
          ? (status.codex.path ?? 'found')
          : (status.codex.problem ?? 'not found')}
      </p>
      {#if status.codex.historyProblem}<p class="text-warning">
          Codex history refresh failed: {status.codex.historyProblem}. Previously imported chats
          remain available.
        </p>{/if}
      {#if status.codex.home}<p class="text-muted-foreground">
          Codex history: <span class="font-mono">{status.codex.home}</span>
        </p>{/if}
      <p class="text-muted-foreground">
        {status.codex.externalAvailable
          ? 'Codex sessions in the shared runtime are shown.'
          : 'Shared Codex live status is unavailable. Saved history still imports; continuing a session requires confirming it is not running elsewhere.'}
      </p>
    {/if}
    <p class={status.externalAvailable ? '' : 'text-muted-foreground'}>
      {status.externalAvailable
        ? 'External sessions (terminal, background) are shown.'
        : 'External sessions are unavailable or disabled. Saved history is still indexed.'}
    </p>
    <p class="text-muted-foreground">
      {#if indexing && indexing.done < indexing.total}
        Indexing history: {indexing.done} of {indexing.total} sessions
      {:else}
        History index is up to date.
      {/if}
    </p>
  {/if}
</section>

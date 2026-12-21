<script lang="ts">
  import HandIcon from '@lucide/svelte/icons/hand';
  import { untrack } from 'svelte';
  import { chatActions } from '../context';
  import { editDiffs, prettyJson, str, summarize } from '../tools';
  import DiffView from './DiffView.svelte';
  import RequestSettled from './RequestSettled.svelte';
  import { asToolCall, suggestionLabel, type RequestItem } from './requests';

  /**
   * A tool permission request (spec §6.4 "Controls"): the tool and its input
   * (command for Bash, diff for edits), then Allow, one "Always allow" per rule
   * Claude Code suggests, and Deny with optional feedback. Bypass-mode
   * suggestions never reach the UI: enabling bypass belongs to the mode picker
   * and its explicit confirmation, not an "Always allow" rule.
   */
  let { item }: { item: RequestItem } = $props();

  const actions = chatActions();
  const agentName = $derived(actions.agentName ?? 'Claude');
  const requests = actions.requests;
  /** At most this many "Always allow" choices are offered. */
  const MAX_SUGGESTIONS = 3;

  const call = $derived(asToolCall(item));
  const input = $derived(
    typeof item.input === 'object' && item.input !== null
      ? (item.input as Record<string, unknown>)
      : {},
  );
  const command = $derived(item.toolName === 'Bash' ? str(input.command) : '');
  const diffs = $derived(editDiffs(call));
  const summary = $derived(summarize(call, { stats: false }));
  const target = $derived(summary.target);
  const processRequest = $derived(
    /^mcp__threadgarden_app__(?:start_process|stop_process|restart_process|process_output)$/.test(
      item.toolName,
    ),
  );
  const readsOutput = $derived(item.toolName === 'mcp__threadgarden_app__process_output');
  /** What a detected script runs: its launcher line ("pnpm run dev") doesn't say. */
  const scriptBody = $derived(processRequest ? str(input.body) : '');
  /** Short facts about the call (a follow-up's "in 20 min"), shown before Allow. */
  const detail = $derived(summary.detail);
  const suggestions = $derived(item.suggestions.slice(0, MAX_SUGGESTIONS));

  let busy = $state(false);
  let error = $state<string | null>(null);
  // Deny with feedback, as far as the user got: kept by the chat while the
  // request waits, so a card shown again goes on with it.
  const fresh = () => ({ feedbackOpen: false, feedback: '' });
  const kept = untrack(() =>
    item.state === 'pending' ? requests?.draft(item.requestId, fresh) : undefined,
  );
  const own = $state(kept ? null : fresh());
  const draft = (kept ?? own)!;
  let feedbackInput = $state<HTMLInputElement | null>(null);

  const answer = async (
    decision: 'allow' | 'allowAlways' | 'deny',
    extra: { suggestionIndex?: number; reason?: string } = {},
  ): Promise<void> => {
    if (!requests || busy) return;
    busy = true;
    error = null;
    try {
      await requests.respond({ requestId: item.requestId, decision, ...extra });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      busy = false;
    }
    // On success the card stays disabled until the service settles the request:
    // a second answer would be refused.
  };

  const openFeedback = (): void => {
    draft.feedbackOpen = true;
    queueMicrotask(() => feedbackInput?.focus());
  };

  const denyWithFeedback = (e: SubmitEvent): void => {
    e.preventDefault();
    const reason = draft.feedback.trim();
    void answer('deny', reason ? { reason } : {});
  };

  const btn =
    'inline-flex h-7 items-center rounded-md border px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-needs-you-500/60 disabled:opacity-50';
</script>

{#if item.state !== 'pending'}
  <RequestSettled {item} decision={requests?.decision(item.requestId)} />
{:else}
  <div
    class="rounded-lg border border-needs-you-500/60 bg-needs-you-500/5 p-3 text-sm shadow-xs"
    role="group"
    aria-label="Permission request: {item.toolName}"
    data-request-id={item.requestId}
  >
    <div class="flex items-center gap-2 text-needs-you-900 dark:text-needs-you-200">
      <HandIcon class="size-4 shrink-0" aria-hidden="true" />
      <span class="font-medium"
        >{item.title ?? (processRequest ? `${summary.verb}?` : `Allow ${item.toolName}?`)}</span
      >
    </div>

    <div class="mt-2 space-y-1.5">
      {#if command}
        <pre
          class="bg-background max-h-48 overflow-auto rounded-md border px-2 py-1.5 font-mono text-xs whitespace-pre-wrap">{command}</pre>
        {#if str(input.description)}
          <p class="text-muted-foreground text-xs">{str(input.description)}</p>
        {/if}
      {:else if diffs}
        {#if str(input.file_path)}
          <p class="text-muted-foreground font-mono text-xs">{str(input.file_path)}</p>
        {/if}
        {#each diffs as d, i (i)}
          <DiffView diff={d.diff} />
        {/each}
      {:else}
        {#if target}
          <p class="font-mono text-xs break-all whitespace-pre-wrap">{target}</p>
        {/if}
        {#if detail}
          <p class="text-muted-foreground text-xs break-all">{detail}</p>
        {/if}
        {#if scriptBody}
          <p class="text-muted-foreground text-xs">Script body (what it runs):</p>
          <pre
            class="bg-background max-h-48 overflow-auto rounded-md border px-2 py-1.5 font-mono text-xs whitespace-pre-wrap">{scriptBody}</pre>
        {/if}
        {#if readsOutput && !item.decisionReason}
          <p class="text-xs">
            Recent output will be shared with the agent. It may contain secrets.
          </p>
        {/if}
        <details class="text-xs">
          <summary class="text-muted-foreground cursor-pointer">Input</summary>
          <pre
            class="bg-background mt-1 max-h-48 overflow-auto rounded-md border px-2 py-1.5 font-mono whitespace-pre-wrap">{prettyJson(
              item.input,
            )}</pre>
        </details>
      {/if}
      {#if item.decisionReason}
        <p class="text-muted-foreground text-xs">{item.decisionReason}</p>
      {/if}
    </div>

    {#if requests}
      <div class="mt-3 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          class="{btn} border-needs-you-600 bg-needs-you-500 text-needs-you-950 hover:bg-needs-you-400"
          data-autofocus
          disabled={busy}
          onclick={() => answer('allow')}>Allow</button
        >
        {#each suggestions as s, i (i)}
          <button
            type="button"
            class="{btn} bg-background hover:bg-muted"
            disabled={busy}
            onclick={() => answer('allowAlways', { suggestionIndex: i })}
            >{suggestionLabel(s)}</button
          >
        {/each}
        {#if !draft.feedbackOpen}
          <button
            type="button"
            class="{btn} bg-background hover:bg-muted"
            disabled={busy}
            onclick={() => answer('deny')}>Deny</button
          >
          <button
            type="button"
            class="text-muted-foreground hover:text-foreground px-1 text-xs underline-offset-2 hover:underline"
            disabled={busy}
            onclick={openFeedback}>Deny with feedback…</button
          >
        {/if}
      </div>
      {#if draft.feedbackOpen}
        <form class="mt-2 flex items-center gap-1.5" onsubmit={denyWithFeedback}>
          <input
            bind:this={feedbackInput}
            bind:value={draft.feedback}
            class="bg-background h-7 min-w-0 flex-1 rounded-md border px-2 text-xs"
            placeholder="Tell {agentName} what to do instead (optional)"
            aria-label="Feedback for {agentName}"
            onkeydown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                draft.feedbackOpen = false;
              }
            }}
          />
          <button type="submit" class="{btn} bg-background hover:bg-muted" disabled={busy}
            >Deny</button
          >
        </form>
      {/if}
      {#if error}
        <p class="text-destructive mt-2 text-xs" role="alert">{error}</p>
      {/if}
    {/if}
  </div>
{/if}

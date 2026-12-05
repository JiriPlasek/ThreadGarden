<script lang="ts">
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import FileCodeIcon from '@lucide/svelte/icons/file-code';
  import FileDiffIcon from '@lucide/svelte/icons/file-diff';
  import type { ToolCallItem } from '../rows';
  import { chatFiles } from '../files-context';
  import { suggestionLabel, type Suggestion } from '../tools';

  /**
   * Claude's `suggest_open` / `suggest_diff` (Claude in Threadgarden): a card
   * "Open src/greet.ts:12" with Claude's reason. Nothing opens until it is
   * clicked; then the file opens in the chat at those lines (the phone: in the
   * file sheet). A refused suggestion shows why, with nothing to click.
   */
  let { item, suggestion }: { item: ToolCallItem; suggestion: Suggestion } = $props();

  const files = chatFiles();
  const label = $derived(suggestionLabel(suggestion));
  const refused = $derived(item.status === 'error');
  const canOpen = $derived(
    !!files?.available && suggestion.path !== null && !refused && item.status !== 'running',
  );
  let note = $state<string | null>(null);
  let opening = $state(false);

  const open = async (): Promise<void> => {
    const path = suggestion.path;
    if (!files || path === null || opening) return;
    opening = true;
    note = null;
    try {
      note = await files.open(
        suggestion.kind === 'diff'
          ? { kind: 'diff', path, source: suggestion.source }
          : {
              kind: 'file',
              path,
              ...(suggestion.line === undefined ? {} : { line: suggestion.line }),
              ...(suggestion.endLine === undefined ? {} : { endLine: suggestion.endLine }),
            },
      );
    } finally {
      opening = false;
    }
  };

  const Icon = $derived(suggestion.kind === 'diff' ? FileDiffIcon : FileCodeIcon);
</script>

<div class="my-1 max-w-xl text-sm" data-suggestion>
  {#if refused}
    <div class="text-muted-foreground flex items-start gap-2.5 rounded-md border px-3 py-2">
      <CircleAlertIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div class="min-w-0">
        <div class="truncate">
          Couldn't suggest <span class="font-mono">{suggestion.given}</span>
        </div>
        {#if item.resultText}
          <div class="text-xs">{item.resultText}</div>
        {/if}
      </div>
    </div>
  {:else}
    <button
      type="button"
      class="bg-card hover:bg-muted/60 focus-visible:ring-ring/50 flex w-full items-start gap-2.5 rounded-md border px-3 py-2 text-left outline-none focus-visible:ring-3 disabled:cursor-default disabled:hover:bg-transparent"
      disabled={!canOpen}
      title={files?.available ? undefined : "This chat's files can't be opened here."}
      onclick={() => void open()}
    >
      <Icon class="text-primary mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1">
        <span class="block truncate font-medium">{label}</span>
        {#if suggestion.reason}
          <span class="text-muted-foreground block text-xs">{suggestion.reason}</span>
        {/if}
      </span>
    </button>
  {/if}
  {#if note}
    <p class="text-muted-foreground mt-1 px-1 text-xs" role="status">{note}</p>
  {/if}
</div>

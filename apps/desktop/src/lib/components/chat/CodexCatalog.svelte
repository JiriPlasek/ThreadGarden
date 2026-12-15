<script lang="ts">
  import type { CodexCatalogKind, CodexCatalogResult } from '@threadgarden/protocol';
  import { useScope } from '#lib/state/context.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';

  let {
    sessionId,
    kind,
    machineName,
    onClose,
  }: {
    sessionId: string;
    kind: CodexCatalogKind;
    machineName: string;
    onClose: () => void;
  } = $props();

  const { api } = useScope();
  const titles = { mcp: 'MCP servers', apps: 'Apps', plugins: 'Installed plugins', hooks: 'Hooks' };
  let query = $state('');
  let result = $state.raw<CodexCatalogResult>();
  let error = $state('');
  const filtered = $derived(
    (result?.items ?? []).filter((item) =>
      `${item.name} ${item.detail}`.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );

  $effect(() => {
    let current = true;
    result = undefined;
    error = '';
    query = '';
    api.request('codex.catalog', { sessionId, kind }).then(
      (value) => {
        if (current) result = value;
      },
      (err: unknown) => {
        if (current) error = err instanceof Error ? err.message : String(err);
      },
    );
    return () => {
      current = false;
    };
  });
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open) onClose();
  }}
>
  <Dialog.Content
    class="max-h-[85dvh] grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-3 p-5 sm:max-w-lg"
  >
    <Dialog.Header>
      <Dialog.Title class="text-base">{titles[kind]}</Dialog.Title>
      <Dialog.Description class="text-xs"
        >Reported by Codex on {machineName}. Manage these in the Codex CLI.</Dialog.Description
      >
    </Dialog.Header>
    <input
      type="search"
      class="bg-background h-9 rounded-md border px-3 text-sm"
      aria-label="Filter {titles[kind]}"
      placeholder="Filter…"
      bind:value={query}
    />
    {#if error}
      <p class="text-destructive text-sm" role="alert">{error}</p>
    {:else if !result}
      <p class="text-muted-foreground text-sm" role="status">Loading…</p>
    {:else}
      <ul
        class="min-h-0 divide-y overflow-y-auto overscroll-contain text-sm"
        aria-label={titles[kind]}
      >
        {#each filtered as item, i (i)}
          <li class="py-2 wrap-anywhere">
            <div class="font-medium">{item.name}</div>
            {#if item.detail}<div class="text-muted-foreground mt-1 text-xs">
                {item.detail}
              </div>{/if}
          </li>
        {:else}
          <li class="text-muted-foreground py-3">
            {result.items.length ? 'No matches.' : 'None reported for this chat.'}
          </li>
        {/each}
      </ul>
      {#if result.truncated}<p class="text-muted-foreground text-xs">
          Showing a partial list. Open Codex to see all entries.
        </p>{/if}
    {/if}
  </Dialog.Content>
</Dialog.Root>

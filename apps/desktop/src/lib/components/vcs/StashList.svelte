<script lang="ts">
  import { GIT_ERRORS, type GitStash } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import { untrack } from 'svelte';
  import { relativeTime } from '#lib/format/time.js';
  import { useApp } from '#lib/state/context.js';
  import { cn } from '#lib/utils.js';
  import { STASH_STALE_TEXT } from './changes';
  import type { GitPanelState } from './panel-state.svelte';

  /**
   * The Git panel's Stashes (spec "Stash"): collapsed, with a count. Stash
   * (an optional message; untracked files too), then Apply, Pop and Drop
   * (behind a confirm) on each, by index and checked by sha: a stash that
   * moved meanwhile is left alone (`STALE`) and the list asked again.
   */
  let {
    ctl,
    generation,
  }: {
    ctl: GitPanelState;
    /** The status store's `generation`: bumped by `git.changed`. */
    generation: number;
  } = $props();

  const { workspaces } = useApp();

  let open = $state(false);
  let stashes = $state.raw<GitStash[]>([]);
  let message = $state('');

  /** Bumped by each load: an answer to an earlier one is dropped. */
  let round = 0;

  const load = async (): Promise<void> => {
    const client = ctl.client;
    if (!client) return;
    const mine = ++round;
    try {
      const list = (await client.stashList()).stashes;
      if (mine !== round) return;
      stashes = list;
      ctl.stashesSeen(list.map((s) => s.sha));
    } catch {
      // The count stays as it was; the next change asks again.
    }
  };

  // Shown, and each time the repository changes: the count is always current.
  $effect(() => {
    void generation;
    untrack(() => void load());
  });

  /** Runs a stash action; a stale index says so, and the list is asked again either way. */
  const act = async (name: string, f: Parameters<GitPanelState['run']>[1]): Promise<boolean> => {
    const ok = await ctl.run(name, f, (code) =>
      code === GIT_ERRORS.stale ? { code, text: STASH_STALE_TEXT } : null,
    );
    // Refused (another action running): nothing changed, so nothing to ask again.
    if (ok || ctl.problem) await load();
    return ok;
  };

  const stash = async (): Promise<void> => {
    if (ctl.busy !== null) return;
    const m = message.trim();
    let stashed = true;
    const ok = await act('stash', async (c) => {
      ({ stashed } = await c.stash({ ...(m ? { message: m } : {}), includeUntracked: true }));
    });
    if (!ok) return;
    if (stashed) message = '';
    else ctl.note = 'Nothing to stash.';
  };

  const apply = (s: GitStash, pop: boolean): Promise<boolean> =>
    act(pop ? 'pop' : 'apply', async (c) => {
      await c.stashApply({ index: s.index, expect: s.sha, pop });
      ctl.stashApplied(s.sha);
    });

  const drop = async (s: GitStash): Promise<void> => {
    const ok = await workspaces.ask({
      title: `Drop ${s.name}?`,
      description: s.message,
      confirmLabel: 'Drop',
      destructive: true,
    });
    if (ok) await act('drop', (c) => c.stashDrop({ index: s.index, expect: s.sha }));
  };

  const small = 'bg-background hover:bg-muted h-6 shrink-0 rounded border px-1.5 text-[0.6875rem]';
</script>

<div data-git-stashes>
  <h3 class="m-0">
    <button
      type="button"
      class="text-muted-foreground flex w-full items-center gap-1 border-t px-2 pt-2 pb-0.5 text-left text-[0.6875rem] font-semibold tracking-wide uppercase"
      aria-expanded={open}
      onclick={() => (open = !open)}
    >
      <ChevronRightIcon
        class={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')}
        aria-hidden="true"
      />
      Stashes
      <span class="font-normal tabular-nums">{stashes.length}</span>
    </button>
  </h3>
  {#if open}
    <div class="flex items-center gap-1 px-2 py-1">
      <input
        type="text"
        aria-label="Stash message"
        placeholder="Message (optional)"
        bind:value={message}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void stash();
          }
        }}
        class="border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-6 min-w-0 flex-1 rounded border bg-transparent px-1.5 text-xs outline-none focus-visible:ring-2"
      />
      <button type="button" class={small} disabled={ctl.busy !== null} onclick={() => void stash()}
        >Stash</button
      >
    </div>
    {#if stashes.length === 0}
      <p class="text-muted-foreground px-3 pb-2 text-xs">No stashes.</p>
    {:else}
      <ul aria-label="Stashes" class="pb-2">
        {#each stashes as s (s.sha)}
          <li class="flex items-center gap-1 px-2 py-0.5 text-xs">
            <span class="min-w-0 flex-1 truncate" title="{s.name} · {s.message}">{s.message}</span>
            <span class="text-muted-foreground shrink-0 text-[0.6875rem]"
              >{relativeTime(s.time)}</span
            >
            <button
              type="button"
              class={small}
              aria-label="Apply {s.name}"
              disabled={ctl.busy !== null}
              onclick={() => void apply(s, false)}>Apply</button
            >
            <button
              type="button"
              class={small}
              aria-label="Pop {s.name}"
              disabled={ctl.busy !== null}
              onclick={() => void apply(s, true)}>Pop</button
            >
            <button
              type="button"
              class={cn(small, 'text-destructive')}
              aria-label="Drop {s.name}"
              disabled={ctl.busy !== null}
              onclick={() => void drop(s)}>Drop</button
            >
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

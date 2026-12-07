<script lang="ts">
  import type { GitStatus } from '@threadgarden/protocol';
  import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
  import { useApp } from '#lib/state/context.js';
  import { abortQuestion, sequenceTitle, type GitDiffTarget } from './changes';
  import type { GitPanelState } from './panel-state.svelte';

  /**
   * A merge, rebase, cherry-pick, revert or `git am` in progress ("Calls made
   * after the builder check"): the bar at the top of the panel names it and
   * lists the conflicted files (each opens its diff), with Abort behind a
   * confirm. Commit (or Continue) is in the commit box.
   */
  let {
    ctl,
    status,
    chatPath,
    onOpenDiff,
  }: {
    ctl: GitPanelState;
    status: GitStatus;
    chatPath: (path: string) => string | null;
    onOpenDiff: (d: GitDiffTarget) => void;
  } = $props();

  const { workspaces } = useApp();

  const title = $derived(sequenceTitle(status));
  const conflicted = $derived(status.entries.filter((e) => e.conflicted));

  const abort = async (): Promise<void> => {
    if (!(await workspaces.ask(abortQuestion(status.state)))) return;
    await ctl.run('abort', (c) => c.abort());
  };
</script>

<section
  aria-label={title}
  class="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs"
  data-git-sequence
>
  <div class="flex items-center gap-2">
    <TriangleAlertIcon
      class="size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
      aria-hidden="true"
    />
    <span class="min-w-0 flex-1 truncate font-medium">{title}</span>
    <button
      type="button"
      class="bg-background hover:bg-muted h-6 shrink-0 rounded border px-2 text-xs"
      disabled={ctl.busy !== null}
      onclick={() => void abort()}>Abort</button
    >
  </div>
  {#if conflicted.length > 0}
    <p class="text-muted-foreground pt-1 text-[0.6875rem]">
      Conflicted: fix them in the editor, then stage them.
    </p>
    <ul class="pt-0.5">
      {#each conflicted as e (e.path)}
        {@const shown = chatPath(e.path) ?? e.path}
        <li>
          <button
            type="button"
            class="text-destructive hover:underline"
            title={e.path}
            onclick={() => onOpenDiff({ path: e.path, source: 'git:unstaged' })}>{shown}</button
          >
        </li>
      {/each}
    </ul>
  {/if}
</section>

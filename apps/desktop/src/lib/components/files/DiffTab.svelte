<script lang="ts">
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import Columns2Icon from '@lucide/svelte/icons/columns-2';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import Rows2Icon from '@lucide/svelte/icons/rows-2';
  import { untrack } from 'svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { codeStyles } from '#lib/code-style.svelte.js';
  import { loadEditor, type DiffHandle } from '#lib/editor/load.js';
  import { editorColorStyle } from '#lib/editor/palette.js';
  import type { DiffDoc } from '#lib/files/diff-doc.svelte.js';
  import { fileProblemText } from '#lib/files/messages.js';
  import { parentOf } from '#lib/files/paths.js';
  import { isPhone } from '#lib/native.js';
  import { cn } from '#lib/utils.js';

  /**
   * A diff tab (files in a chat, spec "Diff tab"): a file before against now,
   * read-only. Unified (one column) by default; side by side on request.
   * "Before" is the file as it was before the chat's first edit, or at the
   * commit the chat started at, as the tab was opened from.
   */
  let {
    doc,
    machineName,
    onOpenFile,
  }: {
    doc: DiffDoc;
    machineName: string;
    /** Opens the file itself in a file tab (not when it is gone). */
    onOpenFile: () => void;
  } = $props();

  let host = $state<HTMLDivElement | null>(null);
  let view = $state.raw<DiffHandle | null>(null);
  let viewProblem = $state<string | null>(null);

  // Read once per diff shown (its status isn't tracked: an error waits for Try again).
  $effect(() => {
    const d = doc;
    untrack(() => void d.ensure());
  });

  const before = $derived(doc.status === 'ready' ? doc.before : null);
  const after = $derived(doc.status === 'ready' ? doc.after : null);
  /** No earlier version is known: the file shows as it is now, with a note. */
  const unknown = $derived(doc.status === 'ready' && doc.baseline?.kind === 'unknown');
  const showable = $derived(after !== null && (before !== null || unknown));
  const same = $derived(showable && !unknown && before === after);

  /** What stands in for the diff when it can't be shown. */
  const note = $derived(
    doc.status === 'ready' &&
      (doc.baseline?.kind === 'binary' || (doc.current && doc.current.kind !== 'text'))
      ? "This file isn't text, so its changes can't be shown."
      : null,
  );

  // The diff, redrawn when either side or the layout changes.
  $effect(() => {
    const el = host;
    const d = doc;
    const layout = doc.layout;
    void doc.revision;
    if (!el || !showable || same) return;
    let gone = false;
    let made: DiffHandle | null = null;
    untrack(() => {
      viewProblem = null;
      const scroll = doc.scrollTop;
      loadEditor()
        .then((m) =>
          m.createDiff({
            parent: el,
            path: doc.path,
            name: doc.name,
            before: unknown ? null : (before ?? ''),
            after: after ?? '',
            layout,
          }),
        )
        .then((v) => {
          if (gone) return v.destroy();
          made = v;
          v.scrollTop = scroll;
          view = v;
        })
        .catch((err: unknown) => {
          viewProblem = `The diff didn't load: ${err instanceof Error ? err.message : String(err)}`;
        });
    });
    return () => {
      gone = true;
      if (made) {
        d.scrollTop = made.scrollTop;
        made.destroy();
      }
      view = null;
    };
  });

  const folder = $derived(parentOf(doc.path));
  const sourceLabel = $derived(
    doc.source === 'sinceStart' ? 'Since this chat started' : 'Edited in this chat',
  );
  const colorStyle = $derived(editorColorStyle(codeStyles.light, codeStyles.dark));
  const barButton =
    'bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2 text-xs';
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-diff-tab={doc.path}>
  <div
    class={cn(
      'flex shrink-0 items-center gap-2 border-b pr-1.5 pl-3 text-xs',
      isPhone ? 'h-11' : 'h-8',
    )}
  >
    <span class="text-muted-foreground min-w-0 truncate" title={doc.path}>
      {#if folder}<span>{folder}/</span>{/if}<span class="text-foreground font-medium"
        >{doc.name}</span
      >
    </span>
    <span class="bg-muted text-muted-foreground shrink-0 rounded px-1.5 leading-5"
      >{sourceLabel}</span
    >
    {#if doc.deleted}
      <span class="text-muted-foreground shrink-0">Deleted</span>
    {/if}
    <div class="ml-auto flex shrink-0 items-center gap-0.5">
      <div class={cn('flex items-center', unknown && 'hidden')} role="group" aria-label="Layout">
        <IconButton
          label="One column"
          pressed={doc.layout === 'unified'}
          onclick={() => (doc.layout = 'unified')}
        >
          <Rows2Icon />
        </IconButton>
        <IconButton
          label="Side by side"
          pressed={doc.layout === 'split'}
          onclick={() => (doc.layout = 'split')}
        >
          <Columns2Icon />
        </IconButton>
      </div>
      {#if !doc.deleted}
        <IconButton label="Open file" onclick={onOpenFile}>
          <FileTextIcon />
        </IconButton>
      {/if}
    </div>
  </div>

  {#if unknown && !note}
    <p class="bg-muted/60 text-muted-foreground shrink-0 px-3 py-1 text-xs" role="note">
      No earlier version known. This is the file as it is now.
    </p>
  {/if}
  <div class="relative min-h-0 flex-1">
    {#if doc.status === 'loading'}
      <div class="flex h-full items-center justify-center p-6">
        <p class="text-muted-foreground text-sm" role="status">Loading…</p>
      </div>
    {:else if doc.status === 'error' && doc.error}
      <div class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <CircleAlertIcon class="text-muted-foreground size-6" aria-hidden="true" />
        <p class="text-muted-foreground max-w-sm text-sm" role="alert">
          {fileProblemText(doc.error, machineName)}
        </p>
        <button type="button" class={barButton} onclick={() => void doc.load()}>Try again</button>
      </div>
    {:else if note}
      <div class="flex h-full items-center justify-center p-6 text-center">
        <p class="text-muted-foreground max-w-sm text-sm" role="note">{note}</p>
      </div>
    {:else if same}
      <div class="flex h-full items-center justify-center p-6 text-center">
        <p class="text-muted-foreground max-w-sm text-sm" role="note">No changes.</p>
      </div>
    {:else if showable}
      {#if viewProblem}
        <p class="text-destructive p-6 text-sm" role="alert">{viewProblem}</p>
      {:else if !view}
        <p class="text-muted-foreground absolute inset-0 p-6 text-sm" role="status">Loading…</p>
      {/if}
      <div
        bind:this={host}
        class={cn('code-colors absolute inset-0', !view && 'invisible')}
        style={colorStyle}
        data-diff
      ></div>
    {/if}
  </div>
</div>

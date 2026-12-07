<script lang="ts">
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import Columns2Icon from '@lucide/svelte/icons/columns-2';
  import FileTextIcon from '@lucide/svelte/icons/file-text';
  import MessageSquarePlusIcon from '@lucide/svelte/icons/message-square-plus';
  import Rows2Icon from '@lucide/svelte/icons/rows-2';
  import { untrack } from 'svelte';
  import type { ChatSnippet } from '#lib/components/composer/tags.js';
  import EditorMenu from './EditorMenu.svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { codeStyles } from '#lib/code-style.svelte.js';
  import { loadEditor, type DiffHandle } from '#lib/editor/load.js';
  import { editorColorStyle } from '#lib/editor/palette.js';
  import type { DiffDoc } from '#lib/files/diff-doc.svelte.js';
  import { diffSourceText } from '#lib/files/diff-source.js';
  import { CONNECTION_CODES } from '#lib/files/file-doc.svelte.js';
  import { fileProblemText } from '#lib/files/messages.js';
  import { gitProblemText } from '#lib/git/git-client.js';
  import { GitDiffDoc } from '#lib/git/git-diff-doc.svelte.js';
  import { GIT_UNSUPPORTED } from '#lib/git/git-status.svelte.js';
  import { hunkMarks, lineCount, type HunkButtons } from '#lib/git/hunks.js';
  import { parentOf } from '#lib/files/paths.js';
  import { copyText, isPhone } from '#lib/native.js';
  import { cn } from '#lib/utils.js';

  /**
   * A diff tab (files in a chat, spec "Diff tab"): a file before against now,
   * read-only. Unified (one column) by default; side by side on request.
   * "Before" is the file as it was before the chat's first edit, or at the
   * commit the chat started at, as the tab was opened from.
   *
   * A git diff (Git panel spec, "Diff tabs from the panel"; `GitDiffDoc`)
   * shows git's own hunks, with Stage, Unstage or Discard beside each where
   * it can act on them (not a commit's, not outside the chat's folder).
   */
  let {
    doc,
    machineName,
    onOpenFile,
    onAddToChat,
  }: {
    doc: DiffDoc | GitDiffDoc;
    machineName: string;
    /** Opens the file itself in a file tab, by its path in the chat's folder (not when it is gone). */
    onOpenFile: (path: string) => void;
    /** Add to chat: lines of either side go to the chat's composer (absent: it takes none). */
    onAddToChat?: (snippet: ChatSnippet) => void;
  } = $props();

  const git = $derived(doc instanceof GitDiffDoc ? doc : null);
  /** The file's path in the chat's folder: null for a git diff of a file outside it. */
  const chatPath = $derived(git ? git.chatPath : doc.path);
  const addable = $derived(onAddToChat && chatPath !== null ? onAddToChat : undefined);

  /** The selection (or the cursor's line) of the side last used; the old side says so. */
  const addToChat = (): void => {
    const v = view;
    const path = chatPath;
    if (!v || !onAddToChat || path === null) return;
    const { side, ...lines } = v.selectedLines();
    onAddToChat({ path, ...lines, ...(side === 'before' ? { side } : {}) });
  };

  const copySelection = (): void => {
    const v = view;
    if (v) void copyText(v.selectedLines().text).catch(() => {});
  };

  let host = $state<HTMLDivElement | null>(null);
  let view = $state.raw<DiffHandle | null>(null);
  let viewProblem = $state<string | null>(null);

  // Read once per diff shown (its status isn't tracked: an error waits for Try again).
  $effect(() => {
    const d = doc;
    untrack(() => void d.ensure());
  });

  // A git diff keeps the chat's git status fresh while shown, and follows it.
  $effect(() => {
    const g = git;
    if (g) return untrack(() => g.markVisible());
  });
  $effect(() => {
    const g = git;
    if (!g) return;
    void g.store.status;
    void g.store.generation;
    untrack(() => void g.refresh());
  });

  const before = $derived(doc.status === 'ready' ? doc.before : null);
  const after = $derived(doc.status === 'ready' ? doc.after : null);
  /** No earlier version is known: the file shows as it is now, with a note. */
  const unknown = $derived(
    !git && doc.status === 'ready' && (doc as DiffDoc).baseline?.kind === 'unknown',
  );
  const showable = $derived(after !== null && (before !== null || unknown));
  const gitDiff = $derived(git?.status === 'ready' ? git.diff : null);
  /** A git diff's sides' modes, when they differ (both there). */
  const modeChange = $derived(
    gitDiff?.oldMode && gitDiff.newMode && gitDiff.oldMode !== gitDiff.newMode
      ? `${gitDiff.oldMode} to ${gitDiff.newMode}`
      : null,
  );
  /** Nothing to show: no hunks (git's say), or the same text before and after. */
  const same = $derived(
    showable && !unknown && (gitDiff ? gitDiff.hunks.length === 0 : before === after),
  );

  /** What stands in for the diff when it can't be shown. */
  const note = $derived.by((): string | null => {
    if (doc.status !== 'ready') return null;
    if (git) {
      const d = gitDiff;
      if (d?.binary) return "This file isn't text, so its changes can't be shown.";
      if (d?.tooLarge) return 'This file is too large to show its changes here.';
      if (same && modeChange) return `Only the file mode changed: ${modeChange}.`;
      if (same && d && d.oldMode === null && d.newMode !== null) return 'Empty file added.';
      if (same && d && d.newMode === null && d.oldMode !== null) return 'Empty file deleted.';
      return null;
    }
    const f = doc as DiffDoc;
    return f.baseline?.kind === 'binary' || (f.current && f.current.kind !== 'text')
      ? "This file isn't text, so its changes can't be shown."
      : null;
  });

  /** Lines above a git diff: a rename, a mode change beside the text's, cut hunks. */
  const gitNotes = $derived.by((): string[] => {
    const d = gitDiff;
    if (!d || note) return [];
    const out: string[] = [];
    if (d.orig) out.push(`Renamed from ${d.orig}`);
    if (modeChange && !same) out.push(`The file mode changed too: ${modeChange}.`);
    // Git sees changes the view can't (the texts differ only in their line breaks).
    if (!same && before === after) out.push('Only the line endings changed.');
    if (d.hunksTruncated) {
      out.push(
        `Too many changes to show them all here. These are the first ${d.hunks.length.toLocaleString('en')}.`,
      );
    }
    return out;
  });

  /** What a git diff's hunks do here, as one value: the view is drawn again only when it changes. */
  const actionsKey = $derived(git?.actions.join(',') ?? '');

  /** Each hunk's buttons on the new side; none for a files diff, a commit's or outside the folder. */
  const hunkButtons = (g: GitDiffDoc | null, text: string): HunkButtons | undefined => {
    const d = g?.diff;
    // Hunk staging isn't on the phone in this version (spec, "Non-goals").
    if (isPhone || !g || !d || g.actions.length === 0 || d.hunks.length === 0) return undefined;
    return {
      marks: hunkMarks(d.hunks, lineCount(text)),
      actions: g.actions,
      onAction: (index, action) => void g.act(index, action),
    };
  };

  // The diff, redrawn when either side or the layout changes.
  $effect(() => {
    const el = host;
    const d = doc;
    const layout = doc.layout;
    void doc.revision;
    void actionsKey;
    const adds = !!addable;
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
            ...(adds ? { onAddToChat: () => addToChat() } : {}),
            hunks: hunkButtons(git, after ?? ''),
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
  const sourceLabel = $derived(diffSourceText(doc.source));
  /** Open file: the file in the chat's folder, there now (a git diff: on its new side). */
  const openable = $derived(
    chatPath !== null &&
      (git ? gitDiff !== null && gitDiff.newMode !== null : !(doc as DiffDoc).deleted),
  );
  const problemText = (p: { code: string; message: string }): string =>
    git && !CONNECTION_CODES.has(p.code)
      ? gitProblemText(p.code, p.message, machineName)
      : fileProblemText(p, machineName);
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
    {#if git ? gitDiff?.newMode === null : (doc as DiffDoc).deleted}
      <span class="text-muted-foreground shrink-0">Deleted</span>
    {/if}
    <div class="ml-auto flex shrink-0 items-center gap-0.5">
      {#if isPhone && addable && showable && !same}
        <!-- The phone has no right-click or keys: Add to chat is a button. -->
        <IconButton label="Add to chat" disabled={!view} onclick={addToChat}>
          <MessageSquarePlusIcon />
        </IconButton>
      {/if}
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
      {#if openable && chatPath !== null}
        {@const path = chatPath}
        <IconButton label="Open file" onclick={() => onOpenFile(path)}>
          <FileTextIcon />
        </IconButton>
      {/if}
    </div>
  </div>

  {#if git?.notice}
    <div
      class={cn(
        'flex shrink-0 items-start gap-2 px-3 py-1 text-xs',
        git.notice.kind === 'error' ? 'bg-destructive/10 text-destructive' : 'bg-muted/60',
      )}
      role={git.notice.kind === 'error' ? 'alert' : 'status'}
    >
      <span class="min-w-0 flex-1 whitespace-pre-wrap">{git.notice.text}</span>
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground shrink-0"
        onclick={() => (git.notice = null)}>Dismiss</button
      >
    </div>
  {/if}
  {#each gitNotes as line (line)}
    <p class="bg-muted/60 text-muted-foreground shrink-0 px-3 py-1 text-xs" role="note">{line}</p>
  {/each}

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
          {problemText(doc.error)}
        </p>
        {#if doc.error.code !== GIT_UNSUPPORTED}
          <button type="button" class={barButton} onclick={() => void doc.load()}>Try again</button>
        {/if}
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
      <EditorMenu onAddToChat={addable && addToChat} onCopy={copySelection}>
        <div
          bind:this={host}
          class={cn('code-colors absolute inset-0', !view && 'invisible')}
          style={colorStyle}
          data-diff
        ></div>
      </EditorMenu>
    {/if}
  </div>
</div>

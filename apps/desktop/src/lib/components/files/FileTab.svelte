<script lang="ts">
  import ArrowDownToLineIcon from '@lucide/svelte/icons/arrow-down-to-line';
  import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import FileXIcon from '@lucide/svelte/icons/file-x';
  import FolderOpenIcon from '@lucide/svelte/icons/folder-open';
  import CommitIcon from '@lucide/svelte/icons/git-commit-horizontal';
  import SearchIcon from '@lucide/svelte/icons/search';
  import TextWrapIcon from '@lucide/svelte/icons/text-wrap';
  import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
  import MessageSquarePlusIcon from '@lucide/svelte/icons/message-square-plus';
  import XIcon from '@lucide/svelte/icons/x';
  import type { ScriptEntry } from '@threadgarden/protocol';
  import { untrack } from 'svelte';
  import type { ChatSnippet } from '#lib/components/composer/tags.js';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import EditorMenu from './EditorMenu.svelte';
  import { codeStyles } from '#lib/code-style.svelte.js';
  import { nameAt } from '#lib/editor/definition-keys.js';
  import { loadEditor, type EditorHandle } from '#lib/editor/load.js';
  import type { DefinitionAsk } from '#lib/files/definition-ask.js';
  import type { ScriptRunner } from '#lib/files/script-runner.js';
  import { isRunnableFile } from '#lib/files/runnable.js';
  import type { Place } from '#lib/files/jump-history.js';
  import { languageName } from '#lib/editor/names.js';
  import { editorColorStyle } from '#lib/editor/palette.js';
  import { editorFocus } from '#lib/files/editor-focus.svelte.js';
  import type { EditorLink, FileDoc } from '#lib/files/file-doc.svelte.js';
  import { fileProblemText, noBlameText, saveProblemText } from '#lib/files/messages.js';
  import { parentOf, showsInFolder, sizeText } from '#lib/files/paths.js';
  import { ariaKeyShortcuts, formatCombos, shortcut } from '#lib/shortcuts.js';
  import { useApp } from '#lib/state/context.js';
  import { copyText, isPhone } from '#lib/native.js';
  import { cn } from '#lib/utils.js';

  /**
   * A file tab (files in a chat, spec "File tab"): the file in an editor,
   * editable at once; ● in its tab while unsaved. Save (Ctrl/Cmd+S) and
   * Revert; search (Ctrl/Cmd+F) and Go to line; highlighting in the look's
   * colours. Images show as images; a binary or too large file says so. A
   * change on disk reloads a tab without edits, else shows "Changed on disk"
   * with Reload and Keep mine; a deleted file says so, and Save puts it back.
   * Save formats first while format on save is on (a note says when it
   * couldn't); Shift+Alt+F formats, Ctrl/Cmd+K S saves without formatting.
   * Blame (not on the phone): on the cursor's line while the setting is on,
   * and the gutter with the Blame toggle, from the chat's machine
   * (`files.blame`). The editor (CodeMirror) loads on first use.
   */
  let {
    doc,
    machineName,
    openLocal,
    onClose,
    focused = () => true,
    onAddToChat,
    onDefinition,
    onBack,
    onForward,
    runner,
  }: {
    doc: FileDoc;
    /** The chat's machine, as the app names it. */
    machineName: string;
    /** "Open in editor" (This PC only); resolves when handed to the system. */
    openLocal?: () => Promise<void>;
    /** Closes the tab (the deleted bar's Close). */
    onClose: () => void;
    /** Its chat is the one in front (side by side, the focused pane): Ctrl/Cmd+S is its. */
    focused?: () => boolean;
    /** Add to chat: lines of this file go to the chat's composer (absent: the chat takes none). */
    onAddToChat?: (snippet: ChatSnippet) => void;
    /**
     * Go to definition (F12, Ctrl/⌘-click) from a place in this file, with its
     * unsaved text when it has edits; resolves to a note to show, or null
     * (absent: the phone, no definitions).
     */
    onDefinition?: (ask: DefinitionAsk) => Promise<string | null>;
    /** Back and forward through the chat's jumps, from where the cursor is. */
    onBack?: (here: Place) => void;
    onForward?: (here: Place) => void;
    /** The ▶ beside the scripts of a config file (absent: none, e.g. the phone). */
    runner?: ScriptRunner;
  } = $props();

  /** After this long without an answer, "Finding definition…". */
  const FINDING_AFTER_MS = 300;
  /** What the last go to definition says ("No definition found for x."), or that it's looking. */
  let definitionNote = $state<string | null>(null);
  let finding = false;
  let asked = 0;

  const goToDefinition = (l: number, c: number): void => {
    if (!onDefinition) return;
    const seq = ++asked;
    const text = String(doc.text);
    finding = true;
    definitionNote = null;
    const slow = setTimeout(() => {
      if (seq === asked) definitionNote = 'Finding definition…';
    }, FINDING_AFTER_MS);
    void onDefinition({
      path: doc.path,
      line: l,
      column: c,
      name: nameAt(text, l, c),
      ...(doc.dirty ? { content: text } : {}),
    }).then((note) => {
      clearTimeout(slow);
      if (seq !== asked) return;
      finding = false;
      definitionNote = note;
    });
  };

  /** The selection (or the cursor's line) as the editor shows it, unsaved edits included. */
  const addToChat = (): void => {
    const e = editor;
    if (!e || !onAddToChat) return;
    onAddToChat({ path: doc.path, ...e.selectedLines() });
  };

  /** Copy from the menu: the selection, or the cursor's line (as VS Code copies). */
  const copySelection = (): void => {
    const e = editor;
    if (e) void copyText(e.selectedLines().text).catch(() => {});
  };

  const { settings, interaction } = useApp();

  let host = $state<HTMLDivElement | null>(null);
  let editor = $state.raw<EditorHandle | null>(null);
  let editorProblem = $state<string | null>(null);
  let line = $state(1);
  let column = $state(1);
  let openProblem = $state<string | null>(null);
  /** The revision of the text the editor shows. */
  let shown = -1;

  // A file (newly) shown: read once, or, shown again, anything that changed while nobody watched.
  $effect(() => {
    const d = doc;
    untrack(() => {
      if (d.status === 'ready') void d.revalidate();
      else void d.ensure();
    });
  });

  const editable = $derived(doc.status === 'ready' && doc.kind === 'text');

  /** Why there's no blame for this file (the toggle's tooltip); null: there is (or may be). */
  const noBlame = $derived(
    noBlameText(
      {
        supported: doc.blameSupported,
        noBlame: doc.blame?.data.noBlame,
        problem: doc.blameProblem,
      },
      machineName,
    ),
  );
  /** The phone has no blame (design: "No phone version"). */
  const blameInline = $derived(!isPhone && settings.blameInline);
  const blameGutter = $derived(!isPhone && settings.blameGutter && noBlame === null);

  // The editor, while the tab shows text; what it holds is kept on the file when it goes.
  $effect(() => {
    const el = host;
    if (!el || !editable) return;
    // The tab may be gone by the time this cleans up: its file is kept here.
    const d = doc;
    let gone = false;
    let made: EditorHandle | null = null;
    let link: EditorLink | null = null;
    untrack(() => {
      editorProblem = null;
      /** The revision of the text the editor is made with (a reload may land while it's made). */
      let madeAt = -1;
      loadEditor()
        .then((m) => {
          madeAt = doc.revision;
          return m.createEditor({
            parent: el,
            path: doc.path,
            name: doc.name,
            text: String(doc.text),
            state: doc.editorState,
            base: () => doc.baseText,
            readOnly: doc.readOnly,
            wrap: settings.wrapLines,
            onChange: (text, dirty) => doc.edit(text, dirty),
            onSave: () => void doc.save(),
            onSaveUnformatted: () => void doc.save({ format: false }),
            onFormat: () => void doc.format(),
            onSwitcher: (typed) => {
              interaction.switcherSeed = typed ?? '';
              interaction.switcherOpen = true;
            },
            onCursor: (l, c) => {
              line = l;
              column = c;
              // A note about the last go to definition goes once the cursor moves on.
              if (!finding) definitionNote = null;
            },
            onAddToChat: () => addToChat(),
            onRun: (name: string) => runScript(name),
            ...(onDefinition
              ? {
                  onDefinition: (l: number, c: number) => goToDefinition(l, c),
                  onBack: () => onBack?.({ path: doc.path, line, column }),
                  onForward: () => onForward?.({ path: doc.path, line, column }),
                }
              : {}),
            blameInline,
            blameGutter,
            copyText,
          });
        })
        .then((e) => {
          if (gone) return e.destroy();
          made = e;
          // A format goes into the editor as one undo step.
          link = { replaceAll: (text) => e.replaceAll(text) };
          d.attach(link);
          // Newer text since (a reload): the effect below shows it.
          shown = madeAt;
          e.scrollTop = doc.scrollTop;
          editor = e;
        })
        .catch((err: unknown) => {
          editorProblem = `The editor didn't load: ${err instanceof Error ? err.message : String(err)}`;
        });
    });
    return () => {
      gone = true;
      if (link) d.detach(link);
      if (made) {
        d.editorState = made.saveState();
        d.scrollTop = made.scrollTop;
        made.destroy();
      }
      editor = null;
    };
  });

  // New text from outside the editor (a reload, Revert): shown where the tab was scrolled.
  $effect(() => {
    const revision = doc.revision;
    const e = editor;
    if (!e || revision === shown) return;
    shown = revision;
    untrack(() => e.setText(String(doc.text)));
  });

  $effect(() => {
    const ro = doc.readOnly;
    editor?.setReadOnly(ro);
  });

  // Quick open asked for this file: its editor takes the focus once it is ready;
  // an image, a binary file or one that fails to load has none, so the ask ends.
  $effect(() => {
    if (editorFocus.doc !== doc) return;
    if (editor) {
      editorFocus.doc = null;
      editor.focus();
    } else if (doc.status === 'error' || (doc.status === 'ready' && doc.kind !== 'text')) {
      editorFocus.doc = null;
    }
  });

  // Lines asked for from the chat (a suggestion card, a path link): shown and highlighted.
  $effect(() => {
    const r = doc.reveal;
    const e = editor;
    if (!r || !e) return;
    untrack(() => {
      doc.reveal = null;
      if (r.column !== undefined) e.revealAt(r.from, r.column);
      else e.revealLines(r.from, r.to);
      // The phone's keyboard would cover the lines.
      if (!isPhone) e.focus();
    });
  });

  $effect(() => {
    const wrap = settings.wrapLines;
    editor?.setWrap(wrap);
  });

  // Blame for the file as saved: asked when the tab shows and for each new
  // version (a save). Shown again, it is asked again: a commit meanwhile
  // changes blame, not the file (the machine keeps its answers, so it's cheap).
  $effect(() => {
    const e = editor;
    const version = doc.version;
    const disk = doc.disk;
    if (!e || isPhone || !doc.blameSupported || version === null || disk !== 'same') return;
    untrack(() => void doc.loadBlame({ again: true }));
  });

  /** The window has the focus again: something outside may have committed. */
  const onWindowFocus = (): void => {
    if (editor && !isPhone) doc.refreshBlame();
  };

  $effect(() => {
    const e = editor;
    const b = doc.blame;
    if (!e) return;
    untrack(() => e.setBlame(b?.data ?? null, b?.base ?? ''));
  });

  $effect(() => {
    const on = blameInline;
    editor?.setBlameInline(on);
  });

  // The scripts of a config file: detected when the editor is up and for each
  // new version (a load or a save), not for every run event.
  let scripts = $state.raw<ScriptEntry[]>([]);
  $effect(() => {
    const e = editor;
    const r = runner;
    const version = doc.version;
    if (!e || !r || version === null || !isRunnableFile(doc.path)) {
      scripts = [];
      return;
    }
    let gone = false;
    untrack(() => {
      r.detect(doc.path)
        .then((entries) => {
          if (!gone) scripts = entries.filter((s) => s.line !== undefined);
        })
        // Not readable, or the machine went away: no ▶.
        .catch(() => {
          if (!gone) scripts = [];
        });
    });
    return () => {
      gone = true;
    };
  });

  // The ▶ of each script, running or not (follows the machine's runs).
  $effect(() => {
    const e = editor;
    const r = runner;
    const list = scripts;
    if (!e) return;
    const folder = parentOf(doc.path);
    e.setRunMarks(
      r
        ? list.map((s) => ({
            line: s.line!,
            name: s.name,
            running: r.runningTab(folder, s.file, s.name) !== undefined,
          }))
        : [],
    );
  });

  const runScript = (name: string): void => {
    const s = scripts.find((x) => x.name === name);
    if (!s || !runner) return;
    void runner.run(parentOf(doc.path), s.file, s.name).then((note) => {
      if (note) definitionNote = note;
    });
  };

  $effect(() => {
    const on = blameGutter;
    editor?.setBlameGutter(on);
  });

  const canSave = $derived(!doc.readOnly && !doc.saving && (doc.dirty || doc.disk === 'deleted'));

  const save = (): void => {
    void doc.save();
  };

  /** Ctrl/Cmd+S anywhere in the tab (the editor handles its own). */
  const onWindowKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey)) return;
    if (e.key.toLowerCase() !== 's' || !focused()) return;
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    e.preventDefault();
    if (canSave) save();
  };

  const program = $derived(showsInFolder(doc.path));
  const openOutside = async (): Promise<void> => {
    openProblem = null;
    try {
      await openLocal?.();
    } catch (err) {
      openProblem = err instanceof Error ? err.message : String(err);
    }
  };

  const folder = $derived(parentOf(doc.path));
  const colorStyle = $derived(editorColorStyle(codeStyles.light, codeStyles.dark));
  const kindLabel = $derived(
    doc.image
      ? doc.image.mime
          .replace(/^image\//, '')
          .replace('+xml', '')
          .toUpperCase()
      : '',
  );

  const barButton =
    'bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2 text-xs';
</script>

<svelte:window onkeydown={onWindowKey} onfocus={onWindowFocus} />

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-file-tab={doc.path}>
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
    {#if doc.dirty}
      <span class="text-muted-foreground shrink-0">Unsaved</span>
    {/if}
    {#if doc.status === 'ready' && doc.readOnly && doc.kind === 'text'}
      <span class="bg-muted text-muted-foreground shrink-0 rounded px-1.5 leading-5">Read-only</span
      >
    {/if}
    <div class="ml-auto flex shrink-0 items-center gap-0.5">
      {#if editable && isPhone && onAddToChat}
        <!-- The phone has no right-click or keys: Add to chat is a button. -->
        <IconButton label="Add to chat" disabled={!editor} onclick={addToChat}>
          <MessageSquarePlusIcon />
        </IconButton>
      {/if}
      {#if editable}
        <IconButton
          label="Search in the file"
          shortcut={shortcut('file-search').combos[0]}
          disabled={!editor}
          onclick={() => editor?.openSearch()}
        >
          <SearchIcon />
        </IconButton>
        <IconButton
          label="Go to line"
          shortcut={shortcut('file-goto-line').combos[0]}
          disabled={!editor}
          onclick={() => editor?.gotoLine()}
        >
          <ArrowDownToLineIcon />
        </IconButton>
        <IconButton
          label="Wrap lines"
          pressed={settings.wrapLines}
          onclick={() => settings.setWrapLines(!settings.wrapLines)}
        >
          <TextWrapIcon />
        </IconButton>
        {#if !isPhone}
          <IconButton
            label={noBlame ?? 'Blame'}
            pressed={noBlame === null ? settings.blameGutter : undefined}
            unavailable={noBlame !== null}
            onclick={() => settings.setBlameGutter(!settings.blameGutter)}
          >
            <CommitIcon />
          </IconButton>
        {/if}
      {/if}
      {#if openLocal}
        <IconButton label={program ? 'Show in folder' : 'Open in editor'} onclick={openOutside}>
          {#if program}<FolderOpenIcon />{:else}<ExternalLinkIcon />{/if}
        </IconButton>
      {/if}
      {#if editable && !doc.readOnly}
        <span class="bg-border mx-1 h-4 w-px" aria-hidden="true"></span>
        <button
          type="button"
          class="{barButton} disabled:opacity-50"
          disabled={!doc.dirty || doc.saving}
          onclick={doc.revert}>Revert</button
        >
        <button
          type="button"
          class="bg-primary text-primary-foreground hover:bg-primary/80 focus-visible:ring-ring/50 ml-1 inline-flex h-6 shrink-0 items-center rounded px-2 text-xs font-medium outline-none focus-visible:ring-3 disabled:opacity-50"
          disabled={!canSave}
          title="Save · {formatCombos(shortcut('file-save').combos).join(' or ')}"
          aria-keyshortcuts={ariaKeyShortcuts(shortcut('file-save').combos)}
          onclick={save}
          >{doc.saving && doc.formatting ? 'Formatting…' : doc.saving ? 'Saving…' : 'Save'}</button
        >
      {/if}
    </div>
  </div>

  {#if doc.disk === 'changed'}
    <div
      class="flex shrink-0 items-center gap-2 bg-amber-500/10 px-3 py-1 text-xs text-amber-900 dark:text-amber-200"
      role="alert"
      aria-label="Changed on disk"
    >
      <TriangleAlertIcon class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1"
        >{#if doc.moved}<span class="font-medium">Changed on disk.</span> This chat moved to {machineName},
          and the file there isn't the one you edited.{:else}<span class="font-medium"
            >Changed on disk.</span
          > Someone else saved this file after you opened it.{/if}</span
      >
      <button type="button" class="{barButton} text-foreground" onclick={() => void doc.reload()}
        >Reload</button
      >
      <button type="button" class="{barButton} text-foreground" onclick={() => void doc.keepMine()}
        >Keep mine</button
      >
    </div>
  {:else if doc.disk === 'deleted'}
    <div
      class="flex shrink-0 items-center gap-2 bg-amber-500/10 px-3 py-1 text-xs text-amber-900 dark:text-amber-200"
      role="alert"
      aria-label="Deleted on disk"
    >
      <FileXIcon class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1"
        >{#if doc.moved}<span class="font-medium">Not on {machineName}.</span> This chat moved there.
          Save creates the file with your text.{:else}<span class="font-medium"
            >Deleted on disk.</span
          >
          {doc.readOnly ? '' : 'Save creates it again.'}{/if}</span
      >
      <button type="button" class="{barButton} text-foreground" onclick={onClose}>Close tab</button>
    </div>
  {/if}
  {#if doc.saveError}
    <p class="bg-destructive/10 text-destructive shrink-0 px-3 py-1 text-xs" role="alert">
      Not saved: {saveProblemText(doc.saveError, machineName)}
    </p>
  {/if}
  {#if doc.formatNote}
    <div
      class="bg-muted/60 text-muted-foreground flex shrink-0 items-center gap-2 py-0.5 pr-1.5 pl-3 text-xs"
      role="status"
    >
      <span class="min-w-0 flex-1">{doc.formatNote}</span>
      <button
        type="button"
        class="hover:bg-muted hover:text-foreground inline-flex size-5 shrink-0 items-center justify-center rounded"
        aria-label="Dismiss"
        onclick={doc.dismissFormatNote}><XIcon class="size-3.5" aria-hidden="true" /></button
      >
    </div>
  {/if}
  {#if openProblem}
    <p class="bg-destructive/10 text-destructive shrink-0 px-3 py-1 text-xs" role="alert">
      {openProblem}
    </p>
  {/if}
  {#if doc.status === 'ready' && doc.kind === 'text' && doc.lossy}
    <p class="bg-muted/60 text-muted-foreground shrink-0 px-3 py-1 text-xs" role="note">
      This file isn't valid UTF-8, so it opens read-only. Characters that can't be read show as �.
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
        <div class="flex gap-2">
          <button type="button" class={barButton} onclick={() => void doc.load()}>Try again</button>
          {#if openLocal && doc.error.code === 'TOO_LARGE'}
            <button type="button" class={barButton} onclick={openOutside}
              >{program ? 'Show in folder' : 'Open in editor'}</button
            >
          {/if}
        </div>
      </div>
    {:else if doc.kind === 'image' && doc.image}
      <div class="flex h-full flex-col items-center justify-center gap-2 overflow-auto p-6">
        <img
          src="data:{doc.image.mime};base64,{doc.image.base64}"
          alt={doc.name}
          class="max-h-[calc(100%-2rem)] max-w-full rounded border object-contain"
        />
        <p class="text-muted-foreground text-xs">{kindLabel} · {sizeText(doc.size)}</p>
      </div>
    {:else if doc.kind === 'binary'}
      <div class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p class="text-muted-foreground max-w-sm text-sm" role="note">
          This file isn't text ({sizeText(doc.size)}), so it can't be shown here.
        </p>
        {#if openLocal}
          <button type="button" class={barButton} onclick={openOutside}
            >{program ? 'Show in folder' : 'Open in editor'}</button
          >
        {/if}
      </div>
    {:else if editable}
      {#if editorProblem}
        <p class="text-destructive p-6 text-sm" role="alert">{editorProblem}</p>
      {:else if !editor}
        <p class="text-muted-foreground absolute inset-0 p-6 text-sm" role="status">Loading…</p>
      {/if}
      <EditorMenu onAddToChat={onAddToChat && addToChat} onCopy={copySelection}>
        <div
          bind:this={host}
          class={cn('code-colors absolute inset-0', !editor && 'invisible')}
          style={colorStyle}
          data-editor
        ></div>
      </EditorMenu>
    {/if}
  </div>

  {#if editable}
    <div
      class="text-muted-foreground flex h-6 shrink-0 items-center gap-3 border-t px-3 text-[0.6875rem] tabular-nums"
      aria-label="File details"
      role="group"
    >
      <span>Ln {line}, Col {column}</span>
      <span title="Line endings: kept as the file has them"
        >{doc.eol === 'crlf' ? 'CRLF' : 'LF'}</span
      >
      <span>{doc.lossy ? 'Not UTF-8' : 'UTF-8'}</span>
      {#if definitionNote}
        <span class="text-foreground min-w-0 truncate" role="status" title={definitionNote}
          >{definitionNote}</span
        >
      {/if}
      <span class="ml-auto shrink-0">{languageName(doc.path)}</span>
    </div>
  {/if}
</div>

<script lang="ts">
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { isPhone, onTrayQuit } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import type { Choice } from '#lib/state/workspaces.svelte.js';

  /**
   * The files' questions (files in a chat): closing tabs or a chat with
   * unsaved edits, overwriting a file changed on disk, saving a deleted file
   * again, moving a chat with unsaved files (a third answer). One at a time,
   * from `workspaces.ask` and `choose`; closing the dialog is No.
   */
  const { workspaces } = useApp();

  let open = $state(false);
  /** Kept while the dialog closes, so its text doesn't go blank. */
  let shown = $state<Choice | null>(null);

  $effect(() => {
    const q = workspaces.question;
    if (q) {
      shown = q;
      open = true;
    } else {
      open = false;
    }
  });

  // Closed without the confirm button (Cancel, Escape): No.
  $effect(() => {
    if (!open && workspaces.question) workspaces.answer(false);
  });

  // The tray's Quit asks about unsaved files first (the phone has no tray).
  $effect(() => {
    if (isPhone) return;
    let stopped = false;
    let off: (() => void) | null = null;
    void onTrayQuit(() => workspaces.confirmQuit()).then((f) => (stopped ? f() : (off = f)));
    return () => {
      stopped = true;
      off?.();
    };
  });

  /** Leaving the page (a reload) with unsaved files asks first, as the browser does. */
  const onBeforeUnload = (e: BeforeUnloadEvent): void => {
    if (!workspaces.anyUnsaved()) return;
    e.preventDefault();
    e.returnValue = '';
  };
</script>

<!-- The tabs' last change is saved before the page goes (it waits a moment otherwise). -->
<svelte:window onbeforeunload={onBeforeUnload} onpagehide={workspaces.flush} />

{#if shown}
  <ConfirmDialog
    bind:open
    title={shown.title}
    description={shown.description}
    confirmLabel={shown.confirmLabel}
    destructive={shown.destructive}
    onConfirm={() => workspaces.answer(true)}
    alternativeLabel={shown.alternative}
    onAlternative={() => workspaces.answer('alternative')}
  />
{/if}

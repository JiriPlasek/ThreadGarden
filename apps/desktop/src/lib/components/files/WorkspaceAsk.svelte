<script lang="ts">
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import type { Question } from '#lib/files/file-doc.svelte.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * The files' questions (files in a chat): closing tabs or a chat with
   * unsaved edits, overwriting a file changed on disk, saving a deleted file
   * again. One at a time, from `workspaces.ask`; closing the dialog is No.
   */
  const { workspaces } = useApp();

  let open = $state(false);
  /** Kept while the dialog closes, so its text doesn't go blank. */
  let shown = $state<Question | null>(null);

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
  />
{/if}

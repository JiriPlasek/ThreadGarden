<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';

  /**
   * A yes/no confirmation. `onConfirm` may be async: the dialog stays open (buttons
   * disabled) until it settles, then closes; a thrown error is shown in the dialog.
   * `children` adds content below the description (e.g. the agents an action stops).
   * `focusAfterConfirm` names where focus goes once a confirmed dialog closes,
   * for when the control that opened it is gone (default: back to that control).
   * `alternativeLabel` adds a third answer between Cancel and the action
   * (`onAlternative`, e.g. "Move without saving"); it closes the dialog.
   */
  let {
    open = $bindable(false),
    title,
    description,
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    destructive = false,
    onConfirm,
    focusAfterConfirm,
    alternativeLabel,
    onAlternative,
    children,
  }: {
    open?: boolean;
    title: string;
    description?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
    onConfirm: () => void | Promise<void>;
    focusAfterConfirm?: () => HTMLElement | null | undefined;
    alternativeLabel?: string;
    onAlternative?: () => void;
    children?: Snippet;
  } = $props();

  let busy = $state(false);
  let error = $state<string | null>(null);
  /** The last close followed a successful confirm. */
  let confirmed = false;

  $effect(() => {
    if (open) {
      error = null;
      confirmed = false;
    }
  });

  const closeAutoFocus = (e: Event): void => {
    const target = confirmed ? focusAfterConfirm?.() : undefined;
    if (!target) return;
    e.preventDefault();
    target.focus();
  };

  const confirm = async (e: MouseEvent): Promise<void> => {
    e.preventDefault();
    busy = true;
    error = null;
    try {
      await onConfirm();
      confirmed = true;
      open = false;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  };
</script>

<AlertDialog.Root bind:open>
  <AlertDialog.Content
    size="sm"
    class="max-h-[90dvh] gap-4 overflow-y-auto p-5 data-[size=sm]:max-w-sm"
    onCloseAutoFocus={closeAutoFocus}
  >
    <AlertDialog.Header>
      <AlertDialog.Title class="text-base">{title}</AlertDialog.Title>
      {#if description}
        <AlertDialog.Description class="text-sm break-words">{description}</AlertDialog.Description>
      {/if}
    </AlertDialog.Header>
    {@render children?.()}
    {#if error}
      <p class="text-destructive text-sm" role="alert">{error}</p>
    {/if}
    <!-- Keep the action as wide as its label; Cancel fills the remaining space. -->
    <AlertDialog.Footer
      class="flex-wrap group-data-[size=sm]/alert-dialog-content:flex sm:justify-between"
    >
      <AlertDialog.Cancel size="sm" class="flex-1" disabled={busy}>{cancelLabel}</AlertDialog.Cancel
      >
      {#if alternativeLabel}
        <AlertDialog.Cancel size="sm" disabled={busy} onclick={() => onAlternative?.()}
          >{alternativeLabel}</AlertDialog.Cancel
        >
      {/if}
      <AlertDialog.Action
        size="sm"
        variant={destructive ? 'destructive' : 'default'}
        disabled={busy}
        onclick={confirm}>{confirmLabel}</AlertDialog.Action
      >
    </AlertDialog.Footer>
  </AlertDialog.Content>
</AlertDialog.Root>

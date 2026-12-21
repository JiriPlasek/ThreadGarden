<script lang="ts">
  import { Dialog as DialogPrimitive } from 'bits-ui';
  import XIcon from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import { ariaKeyShortcuts, formatCombos, shortcut } from '#lib/shortcuts.js';
  import { cn, type WithoutChildrenOrChild } from '#lib/utils.js';
  import DialogOverlay from './dialog-overlay.svelte';
  import DialogPortal from './dialog-portal.svelte';
  import type { Snippet } from 'svelte';
  import type { ComponentProps } from 'svelte';

  let {
    ref = $bindable(null),
    class: className,
    portalProps,
    children,
    fixedHeader,
    showCloseButton = true,
    overlayClass,
    suspended,
    ...restProps
  }: WithoutChildrenOrChild<DialogPrimitive.ContentProps> & {
    portalProps?: WithoutChildrenOrChild<ComponentProps<typeof DialogPortal>>;
    children: Snippet;
    /** Keep this header and the close button in place while the body scrolls. */
    fixedHeader?: Snippet;
    showCloseButton?: boolean;
    /** Extra classes for the overlay behind the dialog (a lighter one, say). */
    overlayClass?: string;
    /** Keep a closed form mounted, without a modal layer or a body scroll lock. */
    suspended?: boolean;
  } = $props();
</script>

<DialogPortal {...portalProps}>
  <DialogOverlay class={overlayClass} />
  <DialogPrimitive.Content
    bind:ref
    data-slot="dialog-content"
    class={cn(
      'bg-popover text-popover-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 ring-foreground/10 grid max-w-[calc(100%_-_2rem)] gap-6 rounded-xl p-6 text-sm ring-1 duration-100 sm:max-w-md fixed top-1/2 left-1/2 z-50 w-full -translate-x-1/2 -translate-y-1/2 outline-none',
      fixedHeader &&
        'flex max-h-[90dvh] flex-col overflow-clip [&>[data-slot=dialog-header]]:shrink-0',
      className,
      suspended && 'hidden',
    )}
    {...restProps}
    forceMount={suspended ?? restProps.forceMount}
    child={suspended === undefined ? undefined : form}
  >
    {@render body()}
  </DialogPrimitive.Content>
</DialogPortal>

<!-- Bits UI releases its scroll lock on close only when using the child snippet.
     Omit the dialog role while hidden so the garden's keyboard shortcuts still work. -->
{#snippet form({ props }: Parameters<NonNullable<DialogPrimitive.ContentProps['child']>>[0])}
  <div {...props} role={suspended ? undefined : 'dialog'} inert={suspended}>
    {@render body()}
  </div>
{/snippet}

{#snippet body()}
  {#if fixedHeader}
    {@render fixedHeader()}
    <!-- Scroll inside the shell's padding, clear of the rounded corners.
         Leave space for focus rings and the native scrollbar. -->
    <div
      data-slot="dialog-body"
      class="-m-1 -mr-3 grid min-h-0 min-w-0 auto-rows-max grid-cols-1 gap-[inherit] overflow-y-auto overscroll-contain p-1 pr-3 [scrollbar-width:thin]"
    >
      {@render children?.()}
    </div>
  {:else}
    {@render children?.()}
  {/if}
  {#if showCloseButton}
    <DialogPrimitive.Close data-slot="dialog-close">
      {#snippet child({ props })}
        <Button
          variant="ghost"
          class="absolute top-4 right-4"
          size="icon-sm"
          {...props}
          title="Close · {formatCombos(shortcut('close-dialog').combos).join(' or ')}"
          aria-keyshortcuts={ariaKeyShortcuts(shortcut('close-dialog').combos)}
        >
          <XIcon />
          <span class="sr-only">Close</span>
        </Button>
      {/snippet}
    </DialogPrimitive.Close>
  {/if}
{/snippet}

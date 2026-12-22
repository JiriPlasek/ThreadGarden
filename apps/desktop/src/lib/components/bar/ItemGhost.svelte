<script lang="ts">
  import { Portal } from 'bits-ui';

  /**
   * The name of what is dragged, beside the pointer (moved by `ItemDrag.ghost`,
   * never laid out again). It hangs on the page itself: inside a dialog, which
   * is centred by a transform, it would stand off by as much.
   */
  let { ghost, label }: { ghost: (node: HTMLElement) => { destroy: () => void }; label: string } =
    $props();
</script>

<Portal>
  <div
    use:ghost
    data-drag-ghost
    aria-hidden="true"
    class="bg-popover text-popover-foreground pointer-events-none fixed top-0 left-0 z-50 rounded-md border px-2.5 py-1 text-xs whitespace-nowrap opacity-90 shadow-lg"
  >
    {label}
  </div>
</Portal>

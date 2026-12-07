<script lang="ts">
  import { formatCombos, shortcut } from '#lib/shortcuts.js';
  import { cn } from '#lib/utils.js';
  /**
   * Vertical drag handle between two columns. Dragging (pointer capture) or the
   * arrow keys change `width` within [min, max]; double-click restores `initial`
   * (or calls `onReset`). The handle moves with the pointer and the arrows: for
   * a column on its right (`side="right"`), moving it left widens the column.
   * `onChange` sees every new width (the caller debounces persistence).
   */
  let {
    width,
    min,
    max,
    initial,
    label,
    side = 'left',
    class: className,
    onChange,
    onReset,
  }: {
    width: number;
    min: number;
    max: number;
    initial: number;
    label: string;
    /** Which side of the handle the resized column is on. */
    side?: 'left' | 'right';
    class?: string;
    onChange: (width: number) => void;
    /** Double-click: instead of `onChange(initial)`. */
    onReset?: () => void;
  } = $props();

  const KEY_STEP = 16;
  let drag: { x: number; width: number } | null = $state(null);

  const clamp = (w: number): number => Math.min(max, Math.max(min, w));
  const set = (w: number): void => {
    const next = clamp(Math.round(w));
    if (next !== width) onChange(next);
  };

  const down = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag = { x: e.clientX, width };
  };
  /** Moving the handle by `dx` px changes the width by this much. */
  const grow = (dx: number): number => (side === 'left' ? dx : -dx);
  const move = (e: PointerEvent): void => {
    if (drag) set(drag.width + grow(e.clientX - drag.x));
  };
  const up = (e: PointerEvent): void => {
    if (!drag) return;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    drag = null;
  };
  const key = (e: KeyboardEvent): void => {
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    if (e.key === 'ArrowLeft') set(width + grow(-step));
    else if (e.key === 'ArrowRight') set(width + grow(step));
    else if (e.key === 'Home') set(min);
    else if (e.key === 'End') set(max);
    else return;
    e.preventDefault();
  };
</script>

<!-- A focusable separator is the WAI-ARIA window-splitter pattern. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  role="separator"
  aria-orientation="vertical"
  aria-label={label}
  title="{label} · {formatCombos(shortcut('resize-arrows').combos).join(
    ' / ',
  )} to resize (Shift for bigger steps), {formatCombos(shortcut('resize-ends').combos).join(
    ' / ',
  )} for limits, {formatCombos(shortcut('resize-reset').combos).join(' or ')} to reset"
  aria-valuenow={width}
  aria-valuemin={min}
  aria-valuemax={max}
  tabindex="0"
  class={cn(
    'group relative z-10 -mx-[3px] w-[7px] shrink-0 cursor-col-resize touch-none outline-none select-none',
    className,
  )}
  onpointerdown={down}
  onpointermove={move}
  onpointerup={up}
  onpointercancel={up}
  ondblclick={() => (onReset ? onReset() : set(initial))}
  onkeydown={key}
>
  <div
    class="bg-border group-hover:bg-ring group-focus-visible:bg-ring mx-auto h-full w-px transition-colors {drag
      ? 'bg-ring'
      : ''}"
  ></div>
</div>

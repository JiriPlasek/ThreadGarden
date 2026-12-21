/** Where a composer picker floats, in viewport pixels. */
export type PickerFrame = { left: number; width: number; bottom: number; maxHeight: number };

/**
 * Places a picker above the caret line, across its composer (`inset` in from
 * each side) and no taller than the room above that line. `host` is the
 * composer's box in the viewport; `anchorBottom` how far above its bottom
 * edge the caret line starts.
 */
export const pickerFrame = (
  host: { left: number; width: number; bottom: number },
  anchorBottom: number,
  viewportHeight: number,
  inset = 8,
  margin = 8,
): PickerFrame => {
  const line = host.bottom - anchorBottom;
  return {
    left: host.left + inset,
    width: Math.max(host.width - 2 * inset, 0),
    bottom: viewportHeight - line,
    maxHeight: Math.max(line - margin, 0),
  };
};

/** Whether this browser can lift an element into the top layer (a popover). */
export const hasTopLayer = (el: HTMLElement): boolean => typeof el.showPopover === 'function';

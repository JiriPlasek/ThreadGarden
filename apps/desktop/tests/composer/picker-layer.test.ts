import { describe, expect, it } from 'vitest';
import { pickerFrame } from '../../src/lib/components/composer/picker-layer';

describe('pickerFrame', () => {
  it('sits on the caret line, across the composer, as tall as the room above', () => {
    // A composer from 100 to 700 across, its bottom at 500 in a 600-high window, caret line 40 up.
    expect(pickerFrame({ left: 100, width: 600, bottom: 500 }, 40, 600)).toEqual({
      left: 108,
      width: 584,
      bottom: 140,
      maxHeight: 452,
    });
  });

  it('never goes negative near the top of the window', () => {
    expect(pickerFrame({ left: 0, width: 10, bottom: 20 }, 16, 300)).toMatchObject({
      width: 0,
      maxHeight: 0,
    });
  });
});

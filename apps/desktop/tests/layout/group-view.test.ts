import { render } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import GroupView from '../../src/lib/components/layout/GroupView.svelte';

/** A group taking the keyboard focus after a key, a menu or a drop (editor groups spec §1). */

/** A chat group holding a chat's own two groups: a file group (not focused) and the chat's (focused). */
const nested = createRawSnippet(() => ({
  render: () => `<div>
    <div data-layout-group="i1">
      <div class="cm-content" contenteditable="true" tabindex="0" data-name="file"></div>
    </div>
    <div data-layout-group="i2" data-focused="true">
      <div class="hidden"><div class="cm-content" contenteditable="true" tabindex="0" data-name="hidden"></div></div>
      <textarea data-name="composer"></textarea>
    </div>
  </div>`,
}));

const focusedName = () => (document.activeElement as HTMLElement | null)?.dataset.name;

describe('GroupView focus', () => {
  it('goes to what the focused inner group shows, not an editor in another or hidden one', async () => {
    const props = { id: 'g1', focused: true, onFocus: () => {}, focusTick: 0, children: nested };
    const { rerender } = render(GroupView, { props });
    await rerender({ ...props, focusTick: 1 });
    await tick();
    await tick();
    expect(focusedName()).toBe('composer');
  });
});

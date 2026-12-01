import { fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AttachmentBadge from '../../src/lib/components/composer/AttachmentBadge.svelte';

/** jsdom has no layout: give the preview's <pre> a scrollable size. */
const scrollable = (scrollTop: number) => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(300);
  const pre = document.querySelector('[data-attachment-preview] pre') as HTMLPreElement;
  pre.scrollTop = scrollTop;
  return pre;
};
const wheel = (target: Element, deltaY: number, timeStamp: number, ctrlKey = false) => {
  const event = new WheelEvent('wheel', { deltaY, ctrlKey, bubbles: true, cancelable: true });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  target.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(10, 350, 100, 20),
  );
});
afterEach(() => vi.restoreAllMocks());

describe('wheel over a paste tile', () => {
  it('scrolls the preview while it can move, then lets the chat scroll', async () => {
    render(AttachmentBadge, { label: 'Paste #1', text: 'a\nb', tile: true });
    const tile = screen.getByRole('button', { name: 'Paste #1' });
    await fireEvent.mouseEnter(tile);
    const pre = scrollable(0);
    expect(wheel(tile, 50, 1000).defaultPrevented).toBe(true);
    expect(pre.scrollTop).toBe(50);
    // At the top the preview cannot move up: the chat gets the wheel.
    pre.scrollTop = 0;
    expect(wheel(tile, -50, 1100).defaultPrevented).toBe(false);
    // At the bottom it cannot move down either.
    pre.scrollTop = 200;
    expect(wheel(tile, 50, 1200).defaultPrevented).toBe(false);
  });

  it('lets a chat scrolled past the tile mid-gesture keep scrolling', async () => {
    render(AttachmentBadge, { label: 'Paste #1', text: 'a\nb', tile: true });
    const tile = screen.getByRole('button', { name: 'Paste #1' });
    await fireEvent.mouseEnter(tile);
    const pre = scrollable(0);
    // The gesture began over the chat, then the tile scrolled under the pointer.
    wheel(document.body, 50, 5000);
    expect(wheel(tile, 50, 5050).defaultPrevented).toBe(false);
    expect(pre.scrollTop).toBe(0);
    // A fresh gesture that starts on the tile scrolls the preview.
    expect(wheel(tile, 50, 6000).defaultPrevented).toBe(true);
  });

  it('leaves ctrl+wheel (pinch-zoom) to the webview', async () => {
    render(AttachmentBadge, { label: 'Paste #1', text: 'a\nb', tile: true });
    const tile = screen.getByRole('button', { name: 'Paste #1' });
    await fireEvent.mouseEnter(tile);
    const pre = scrollable(0);
    expect(wheel(tile, 50, 9000, true).defaultPrevented).toBe(false);
    expect(pre.scrollTop).toBe(0);
  });

  it('keeps a sent tile out of the tab order', () => {
    render(AttachmentBadge, { label: 'Paste #1', text: 'a', tile: true, tabbable: false });
    expect(screen.getByRole('button', { name: 'Paste #1' }).tabIndex).toBe(-1);
  });
});

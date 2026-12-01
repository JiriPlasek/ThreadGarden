import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageRef } from '@threadgarden/protocol';
import Attachments from '../../src/lib/components/composer/Attachments.svelte';
import { createThumbnails } from '../../src/lib/components/composer/thumbnails';

const image = (data: string): ImageRef => ({ mediaType: 'image/png', data });

describe('thumbnail cache', () => {
  const setup = (idleLimit = 2) => {
    let made = 0;
    const urls: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urls.push(`blob:thumb-${urls.length + 1}`);
      return urls.at(-1)!;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void revoked.push(url));
    const cache = createThumbnails({
      render: async () => {
        made++;
        return new Blob(['thumb']);
      },
      idleLimit,
      supported: () => true,
    });
    return { cache, made: () => made, revoked };
  };
  afterEach(() => vi.restoreAllMocks());

  it('makes one thumbnail per image however many tiles show it, and keeps it while idle', async () => {
    const { cache, made, revoked } = setup();
    const first = cache.acquire(image('YWJj'));
    // A copy of the same image (another message, a re-fetched row) shares it.
    const second = cache.acquire(image('YWJj'));
    expect(await first.ready).toBe('blob:thumb-1');
    expect(second).toBe(first);
    cache.release(image('YWJj'));
    cache.release(image('YWJj'));
    // A row scrolled back into view gets the same thumbnail without another decode.
    expect(cache.acquire(image('YWJj')).url).toBe('blob:thumb-1');
    expect(made()).toBe(1);
    expect(revoked).toEqual([]);
  });

  it('revokes the oldest idle thumbnails beyond the limit, never one in use', async () => {
    const { cache, revoked } = setup(1);
    for (const data of ['a', 'b', 'c']) await cache.acquire(image(data)).ready;
    cache.release(image('a'));
    cache.release(image('b'));
    expect(revoked).toEqual(['blob:thumb-1']);
    expect(cache.size()).toBe(2);
    cache.release(image('c'));
    expect(revoked).toEqual(['blob:thumb-1', 'blob:thumb-2']);
  });

  it('revokes a thumbnail that lands after it was evicted', async () => {
    const { cache, revoked } = setup(0);
    const pending = cache.acquire(image('slow'));
    cache.release(image('slow'));
    await pending.ready;
    expect(revoked).toEqual(['blob:thumb-1']);
    expect(cache.size()).toBe(0);
  });

  it('falls back to the full image where the webview cannot downscale', async () => {
    const cache = createThumbnails({
      render: () => Promise.reject(new Error('no decoder')),
      supported: () => true,
    });
    expect(await cache.acquire(image('YWJj')).ready).toBe('data:image/png;base64,YWJj');
    const unsupported = createThumbnails({ supported: () => false });
    expect(unsupported.acquire(image('ZGVm')).url).toBe('data:image/png;base64,ZGVm');
  });
});

describe('image tiles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('show a cached thumbnail, reused across remounts, and keep the full image for the preview', async () => {
    const decode = vi.fn(async () => ({ width: 1600, height: 900, close: () => {} }));
    vi.stubGlobal('createImageBitmap', decode);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback) {
      callback(new Blob(['thumb']));
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tile-thumbnail');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    const shown = image('dGlsZQ==');
    const mount = () => render(Attachments, { images: [shown], numbers: [3] });

    const first = mount();
    const tile = (): HTMLImageElement => screen.getByRole('img', { name: 'Attached image 3' });
    await waitFor(() => expect(tile().getAttribute('src')).toBe('blob:tile-thumbnail'));
    expect(tile().getAttribute('decoding')).toBe('async');
    expect(tile().getAttribute('loading')).toBe('lazy');
    // A square cover crop of the middle, scaled to the tile's size at 2x.
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 350, 0, 900, 900, 0, 0, 112, 112);
    await fireEvent.focus(screen.getByRole('button', { name: 'Image #3, preview' }));
    const preview = document.querySelector('[data-attachment-preview] img')!;
    expect(preview.getAttribute('src')).toBe('data:image/png;base64,dGlsZQ==');

    first.unmount();
    mount();
    expect(tile().getAttribute('src')).toBe('blob:tile-thumbnail');
    expect(decode).toHaveBeenCalledTimes(1);
  });
});

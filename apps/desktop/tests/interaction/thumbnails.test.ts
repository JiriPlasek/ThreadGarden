import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageRef } from '@threadgarden/protocol';
import Attachments from '../../src/lib/components/composer/Attachments.svelte';
import { createThumbnails, imageKey } from '../../src/lib/components/composer/thumbnails';

const image = (data: string): ImageRef => ({ mediaType: 'image/png', data });
/** Lets the queue's task yield and the renders it started settle. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const settled = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await tick();
};

describe('image keys', () => {
  it('give copies of the same image one short key and different images different ones', () => {
    const big = 'QUJD'.repeat(500_000);
    const key = imageKey(image(big));
    expect(key.length).toBeLessThan(64);
    // IPC hands a reloaded chat fresh strings: equal content must still match.
    expect(imageKey(image(String(big.slice(0, -1) + 'D')))).toBe(key);
    expect(imageKey(image(`${big.slice(0, -1)}E`))).not.toBe(key);
    expect(imageKey(image(`E${big.slice(1)}`))).not.toBe(key);
    expect(imageKey({ mediaType: 'image/jpeg', data: big })).not.toBe(key);
  });
});

describe('thumbnail cache', () => {
  const setup = ({ idleLimit = 2, concurrency = 2 } = {}) => {
    const started: string[] = [];
    const pending = new Map<string, () => void>();
    const urls: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urls.push(`blob:thumb-${urls.length + 1}`);
      return urls.at(-1)!;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void revoked.push(url));
    let hold = false;
    const cache = createThumbnails({
      render: (img) => {
        started.push(img.data);
        if (!hold) return Promise.resolve(new Blob(['thumb']));
        return new Promise((resolve) => pending.set(img.data, () => resolve(new Blob(['t']))));
      },
      idleLimit,
      concurrency,
      supported: () => true,
    });
    return {
      cache,
      started,
      revoked,
      hold: () => (hold = true),
      finish: (data: string) => pending.get(data)!(),
    };
  };
  afterEach(() => vi.restoreAllMocks());

  it('makes one thumbnail per image however many tiles show it, and keeps it while idle', async () => {
    const { cache, started, revoked } = setup();
    const first = cache.acquire(image('YWJj'));
    // A fresh copy of the same image (another message, a reloaded chat) shares it.
    const second = cache.acquire(image('YWJj'));
    expect(second).toBe(first);
    await first.ready;
    expect(first.url).toBe('blob:thumb-1');
    cache.release(image('YWJj'));
    cache.release(image('YWJj'));
    // A row scrolled back into view gets the same thumbnail without another decode.
    expect(cache.acquire(image('YWJj')).url).toBe('blob:thumb-1');
    expect(started).toHaveLength(1);
    expect(revoked).toEqual([]);
  });

  it('never keeps an image’s data, made, queued or failed', async () => {
    const data = 'QUJD'.repeat(10_000);
    const cache = createThumbnails({
      render: () => Promise.reject(new Error('no decoder')),
      supported: () => true,
    });
    const failed = cache.acquire(image(data));
    await failed.ready;
    expect(failed.fallback).toBe(true);
    expect(failed.url).toBeNull();
    const unsupported = createThumbnails({ supported: () => false });
    expect(unsupported.acquire(image(`${data}x`)).fallback).toBe(true);
    for (const held of [cache.held(), unsupported.held()])
      expect(JSON.stringify(held)).not.toContain(data.slice(0, 64));
  });

  it('never decodes in the task that mounted the tile', async () => {
    const { cache, started } = setup();
    cache.acquire(image('YWJj'));
    await Promise.resolve();
    expect(started).toEqual([]);
    await tick();
    expect(started).toEqual(['YWJj']);
  });

  it('decodes at most `concurrency` images at once, in order', async () => {
    const { cache, started, hold, finish } = setup({ concurrency: 2 });
    hold();
    for (const data of ['a', 'b', 'c', 'd']) cache.acquire(image(data));
    await settled();
    expect(started).toEqual(['a', 'b']);
    expect(cache.running()).toBe(2);
    finish('a');
    await settled();
    expect(started).toEqual(['a', 'b', 'c']);
    expect(cache.running()).toBe(2);
  });

  it('drops queued and running work whose tiles all unmounted', async () => {
    const { cache, started, hold, finish, revoked } = setup({ concurrency: 1 });
    hold();
    const running = cache.acquire(image('a'));
    cache.acquire(image('b'));
    await settled();
    expect(started).toEqual(['a']);
    // Scrolled away before its turn: it never starts.
    cache.release(image('b'));
    // Scrolled away mid-decode: its result is thrown away.
    cache.release(image('a'));
    finish('a');
    await settled();
    expect(started).toEqual(['a']);
    expect(running.url).toBeNull();
    expect(cache.size()).toBe(0);
    expect(cache.held()).toEqual([]);
    expect(revoked).toEqual([]);
    expect(cache.running()).toBe(0);
  });

  it('revokes the oldest idle thumbnails beyond the limit, never one in use', async () => {
    const { cache, revoked } = setup({ idleLimit: 1 });
    for (const data of ['a', 'b', 'c']) cache.acquire(image(data));
    await settled();
    cache.release(image('a'));
    cache.release(image('b'));
    expect(revoked).toEqual(['blob:thumb-1']);
    expect(cache.size()).toBe(2);
    cache.release(image('c'));
    expect(revoked).toEqual(['blob:thumb-1', 'blob:thumb-2']);
  });
});

describe('image tiles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('show a cached thumbnail, reused across remounts, and keep the full image for the preview', async () => {
    const decode = vi.fn(async () => ({ width: 448, height: 252, close: () => {} }));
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
    // Mounting never decodes: that waits for a later task.
    expect(decode).not.toHaveBeenCalled();
    await waitFor(() => expect(tile().getAttribute('src')).toBe('blob:tile-thumbnail'));
    expect(tile().getAttribute('decoding')).toBe('async');
    expect(tile().getAttribute('loading')).toBe('lazy');
    // Decoded small where the webview can, upright as the preview shows it.
    expect(decode).toHaveBeenCalledWith(
      expect.any(Blob),
      expect.objectContaining({ resizeWidth: 448, imageOrientation: 'from-image' }),
    );
    // A square cover crop of the middle, scaled to the tile's size at 2x.
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 98, 0, 252, 252, 0, 0, 112, 112);
    await fireEvent.focus(screen.getByRole('button', { name: 'Image #3, preview' }));
    const preview = document.querySelector('[data-attachment-preview] img')!;
    expect(preview.getAttribute('src')).toBe('data:image/png;base64,dGlsZQ==');

    first.unmount();
    mount();
    expect(tile().getAttribute('src')).toBe('blob:tile-thumbnail');
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('fall back to the image’s own data when no thumbnail can be made', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => Promise.reject(new Error('corrupt'))),
    );
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:never');
    render(Attachments, { images: [image('YnJva2Vu')], numbers: [1] });
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Attached image 1' }).getAttribute('src')).toBe(
        'data:image/png;base64,YnJva2Vu',
      ),
    );
  });
});

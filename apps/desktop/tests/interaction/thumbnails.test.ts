import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageRef } from '@threadgarden/protocol';
import Attachments from '../../src/lib/components/composer/Attachments.svelte';
import {
  createThumbnails,
  imageKey,
  renderThumbnail,
} from '../../src/lib/components/composer/thumbnails';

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
    // A change in the middle, at one of the evenly spaced sampled chars.
    const middle = 4096 + Math.floor(4000 * ((big.length - 8192) / 8192));
    const changed = `${big.slice(0, middle)}${big[middle] === 'Q' ? 'R' : 'Q'}${big.slice(middle + 1)}`;
    expect(changed.length).toBe(big.length);
    expect(imageKey(image(changed))).not.toBe(key);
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

  it('drops queued work whose tiles all unmounted, before it starts', async () => {
    const { cache, started, hold } = setup({ concurrency: 1 });
    hold();
    cache.acquire(image('a'));
    cache.acquire(image('b'));
    await settled();
    cache.release(image('b'));
    expect(cache.held().map((h) => h.key)).toEqual([imageKey(image('a'))]);
    expect(started).toEqual(['a']);
  });

  it('lets a running decode finish into the idle cache for the remount', async () => {
    const { cache, started, hold, finish } = setup({ concurrency: 1 });
    hold();
    cache.acquire(image('a'));
    await settled();
    // Scrolled away mid-decode: the decode cannot be stopped, so its result is kept.
    cache.release(image('a'));
    const remounted = cache.acquire(image('a'));
    finish('a');
    await remounted.ready;
    expect(remounted.url).toBe('blob:thumb-1');
    cache.release(image('a'));
    // And when nobody came back before it finished, the next mount still reuses it.
    cache.acquire(image('b'));
    await settled();
    cache.release(image('b'));
    finish('b');
    await settled();
    expect(cache.acquire(image('b')).url).toBe('blob:thumb-2');
    expect(started).toEqual(['a', 'b']);
    expect(cache.running()).toBe(0);
  });

  it('retries a failed thumbnail once on a later mount, then keeps the fallback', async () => {
    let tries = 0;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retried');
    const cache = createThumbnails({
      render: () => {
        tries++;
        return Promise.reject(new Error('out of memory'));
      },
      supported: () => true,
    });
    const first = cache.acquire(image('YWJj'));
    await first.ready;
    expect(first.fallback).toBe(true);
    cache.release(image('YWJj'));
    const second = cache.acquire(image('YWJj'));
    await second.ready;
    expect(second.fallback).toBe(true);
    cache.release(image('YWJj'));
    const third = cache.acquire(image('YWJj'));
    expect(third).toBe(second);
    await settled();
    expect(tries).toBe(2);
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
    // Upright, as the preview shows it.
    expect(decode).toHaveBeenCalledWith(
      expect.any(Blob),
      expect.objectContaining({ imageOrientation: 'from-image' }),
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

/** A PNG whose header says `width` x `height` (enough for the size read). */
const png = (width: number, height: number): ImageRef => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(
    [...'IHDR'].map((c) => c.charCodeAt(0)),
    12,
  );
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return { mediaType: 'image/png', data: Buffer.from(bytes).toString('base64') };
};

describe('thumbnail decode size', () => {
  const decodes = (...results: [number, number][]) => {
    type Decoded = { width: number; height: number; close: () => void };
    const decode = vi.fn<(...args: unknown[]) => Promise<Decoded>>(async () => {
      const [width, height] = results.shift() ?? [112, 112];
      return { width, height, close: () => {} };
    });
    vi.stubGlobal('createImageBitmap', decode);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: () => {},
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback) {
      callback(new Blob(['thumb']));
    });
    return decode;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shrinks a wide strip by its height, so its short side stays sharp', async () => {
    const decode = decodes([1075, 112]);
    await renderThumbnail(png(1920, 200));
    const options = decode.mock.calls[0]![1] as ImageBitmapOptions;
    expect(options).toMatchObject({ resizeHeight: 112, imageOrientation: 'from-image' });
    expect(options.resizeWidth).toBeUndefined();
  });

  it('shrinks a tall image by its width', async () => {
    const decode = decodes([112, 1075]);
    await renderThumbnail(png(200, 1920));
    const options = decode.mock.calls[0]![1] as ImageBitmapOptions;
    expect(options).toMatchObject({ resizeWidth: 112 });
    expect(options.resizeHeight).toBeUndefined();
  });

  it('never enlarges an image already narrower than a tile', async () => {
    const decode = decodes([20, 2000]);
    await renderThumbnail(png(20, 2000));
    const options = decode.mock.calls[0]![1] as ImageBitmapOptions;
    expect(options.resizeWidth).toBeUndefined();
    expect(options.resizeHeight).toBeUndefined();
  });

  it('decodes only the middle square of a strip too long to decode whole', async () => {
    const decode = decodes([100, 100]);
    await renderThumbnail(png(100, 100_000));
    expect(decode.mock.calls[0]!.slice(1)).toEqual([
      0,
      49_950,
      100,
      100,
      expect.objectContaining({ resizeWidth: 100, resizeHeight: 100 }),
    ]);
  });

  it('decodes again by the other side when EXIF turned the image a quarter', async () => {
    const decode = decodes([63, 112], [112, 199]);
    await renderThumbnail(png(1600, 900));
    expect(decode).toHaveBeenCalledTimes(2);
    expect(decode.mock.calls[1]![1]).toMatchObject({ resizeWidth: 112 });
  });
});

import type { ImageRef } from '@threadgarden/protocol';

/** Tiles are 56 CSS px; twice that stays sharp on high-density screens. */
export const THUMBNAIL_SIZE = 112;
/**
 * Unused thumbnails kept so a row scrolled back into the virtual list reuses its
 * thumbnail instead of decoding the full image again. Each one is a 112 px image
 * (roughly 5-50 KB) and a short key; the cache never holds an image's own data.
 */
export const IDLE_LIMIT = 200;
/** Full-size decodes at once: a 4K screenshot is ~33 MB of pixels while it decodes. */
export const CONCURRENCY = 2;
/**
 * Decoding at this width keeps the short side of anything up to 4:1 at least
 * `THUMBNAIL_SIZE` for the square crop; webviews that ignore resize options
 * decode at full size and the crop still works.
 */
const DECODE_WIDTH = THUMBNAIL_SIZE * 4;

export const dataUrl = (image: ImageRef): string => `data:${image.mediaType};base64,${image.data}`;

const SAMPLE = 16_384;
const keys = new WeakMap<ImageRef, string>();
/**
 * A short identity for an image's data: its type, length and a hash of a bounded
 * sample (both ends, where formats keep headers and checksums, and evenly spaced
 * chars between). Keying a map by the full base64 would keep every image alive
 * and hash megabytes per lookup; memoised per ImageRef so a row re-rendering
 * does not even sample again. Two different images sharing a key would only
 * share a tile picture; the preview always shows the image's own data.
 */
export const imageKey = (image: ImageRef): string => {
  let key = keys.get(image);
  if (key !== undefined) return key;
  const data = image.data;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  const mix = (i: number): void => {
    const c = data.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  };
  if (data.length <= SAMPLE) {
    for (let i = 0; i < data.length; i++) mix(i);
  } else {
    const edge = SAMPLE / 4;
    for (let i = 0; i < edge; i++) mix(i);
    for (let i = data.length - edge; i < data.length; i++) mix(i);
    const step = (data.length - 2 * edge) / (SAMPLE / 2);
    for (let i = 0; i < SAMPLE / 2; i++) mix(edge + Math.floor(i * step));
  }
  key = `${image.mediaType}:${data.length}:${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
  keys.set(image, key);
  return key;
};

const base64Bytes = (data: string): Uint8Array<ArrayBuffer> => {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> })
    .fromBase64;
  if (native) return native(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/** Downscales once to a square cover crop; the queue runs it in its own task, never at mount. */
export const renderThumbnail = async (
  image: ImageRef,
  signal: AbortSignal,
  size = THUMBNAIL_SIZE,
): Promise<Blob> => {
  const source = new Blob([base64Bytes(image.data)], { type: image.mediaType });
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(source, {
    resizeWidth: DECODE_WIDTH,
    resizeQuality: 'medium',
    // The default, spelled out: a phone photo's EXIF rotation must match the preview.
    imageOrientation: 'from-image',
  });
  try {
    signal.throwIfAborted();
    const side = Math.min(bitmap.width, bitmap.height);
    const out = Math.min(size, side);
    const canvas = document.createElement('canvas');
    canvas.width = out;
    canvas.height = out;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No 2D canvas');
    context.imageSmoothingQuality = 'high';
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      out,
      out,
    );
    // WebKit cannot encode WebP and hands back a PNG instead, which is fine at this size.
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('No thumbnail'))),
        'image/webp',
        0.85,
      ),
    );
  } finally {
    bitmap.close();
  }
};

export type Thumbnail = {
  /** The thumbnail's object URL once made. */
  readonly url: string | null;
  /** It could not be made: show the image's own data instead. */
  readonly fallback: boolean;
  /** Settles when `url` or `fallback` is set, or the work was dropped. */
  readonly ready: Promise<void>;
};
type Entry = {
  key: string;
  users: number;
  url: string | null;
  fallback: boolean;
  ready: Promise<void>;
  settle: () => void;
  /** Held only until the work starts, so a queued row can still be dropped cheaply. */
  image: ImageRef | null;
  state: 'queued' | 'running' | 'done';
  controller: AbortController;
};

const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Thumbnails shared by every tile showing the same image, counted by users. New
 * ones wait in a queue that makes `concurrency` at a time, each in a later task than
 * the mount that asked for it; work whose tiles all unmounted is dropped. An unused
 * thumbnail idles until `idleLimit` newer ones push it out, then its URL is revoked.
 */
export const createThumbnails = ({
  render = renderThumbnail,
  idleLimit = IDLE_LIMIT,
  concurrency = CONCURRENCY,
  supported = () =>
    typeof createImageBitmap === 'function' && typeof URL.createObjectURL === 'function',
}: {
  render?: (image: ImageRef, signal: AbortSignal) => Promise<Blob>;
  idleLimit?: number;
  concurrency?: number;
  supported?: () => boolean;
} = {}) => {
  const entries = new Map<string, Entry>();
  const idle = new Set<string>();
  const queue: Entry[] = [];
  let running = 0;

  const finish = (entry: Entry, url: string | null): void => {
    entry.state = 'done';
    entry.url = url;
    entry.fallback = url === null;
    entry.settle();
  };
  const run = async (entry: Entry, image: ImageRef): Promise<void> => {
    const { signal } = entry.controller;
    try {
      await nextTask();
      signal.throwIfAborted();
      const blob = await render(image, signal);
      signal.throwIfAborted();
      finish(entry, URL.createObjectURL(blob));
    } catch {
      if (!signal.aborted) finish(entry, null);
    }
  };
  const pump = (): void => {
    while (running < concurrency && queue.length > 0) {
      const entry = queue.shift()!;
      const image = entry.image!;
      entry.image = null;
      entry.state = 'running';
      running++;
      void run(entry, image).finally(() => {
        running--;
        pump();
      });
    }
  };
  const evict = (): void => {
    for (const key of idle) {
      if (idle.size <= idleLimit) break;
      idle.delete(key);
      const entry = entries.get(key)!;
      entries.delete(key);
      if (entry.url) URL.revokeObjectURL(entry.url);
    }
  };

  const acquire = (image: ImageRef): Thumbnail => {
    const key = imageKey(image);
    let entry = entries.get(key);
    if (!entry) {
      let settle = (): void => {};
      const ready = new Promise<void>((resolve) => (settle = resolve));
      entry = {
        key,
        users: 0,
        url: null,
        fallback: false,
        ready,
        settle,
        image,
        state: 'queued',
        controller: new AbortController(),
      };
      entries.set(key, entry);
      if (supported()) {
        queue.push(entry);
        pump();
      } else {
        entry.image = null;
        finish(entry, null);
      }
    }
    idle.delete(key);
    entry.users++;
    return entry;
  };
  const release = (image: ImageRef): void => {
    const key = imageKey(image);
    const entry = entries.get(key);
    if (!entry || --entry.users > 0) return;
    if (entry.state === 'done') {
      idle.add(key);
      evict();
      return;
    }
    // Nobody shows it any more: drop the queued or running work and its image.
    entries.delete(key);
    entry.controller.abort();
    entry.image = null;
    const queued = queue.indexOf(entry);
    if (queued !== -1) queue.splice(queued, 1);
    entry.settle();
  };
  /** What the cache holds, for tests: never an image's data. */
  const held = (): { key: string; url: string | null; fallback: boolean; queued: boolean }[] =>
    [...entries.values()].map((e) => ({
      key: e.key,
      url: e.url,
      fallback: e.fallback,
      queued: e.image !== null,
    }));
  return {
    acquire,
    release,
    held,
    size: (): number => entries.size,
    running: (): number => running,
  };
};

export const thumbnails = createThumbnails();

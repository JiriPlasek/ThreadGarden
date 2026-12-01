import type { ImageRef } from '@threadgarden/protocol';

/** Tiles are 56 CSS px; twice that stays sharp on high-density screens. */
export const THUMBNAIL_SIZE = 112;
/**
 * Unused thumbnails kept so a row scrolled back into the virtual list reuses its
 * thumbnail instead of decoding the full image again; a thumbnail is a few KB.
 */
export const IDLE_LIMIT = 200;

const dataUrl = (image: ImageRef): string => `data:${image.mediaType};base64,${image.data}`;

/** Downscales once, off the main thread where the webview allows, to a square cover crop. */
export const renderThumbnail = async (image: ImageRef, size = THUMBNAIL_SIZE): Promise<Blob> => {
  const binary = atob(image.data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: image.mediaType }));
  try {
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
  /** Null while the thumbnail is being made. */
  url: string | null;
  ready: Promise<string>;
};
type Entry = Thumbnail & { users: number; owned: boolean };

/**
 * Thumbnails shared by every tile showing the same image (keyed by its data), counted
 * by users. An unused one idles until `idleLimit` newer ones push it out, then its
 * object URL is revoked. Where the webview cannot downscale, the full image is used.
 */
export const createThumbnails = ({
  render = renderThumbnail,
  idleLimit = IDLE_LIMIT,
  supported = () =>
    typeof createImageBitmap === 'function' && typeof URL.createObjectURL === 'function',
}: {
  render?: (image: ImageRef) => Promise<Blob>;
  idleLimit?: number;
  supported?: () => boolean;
} = {}) => {
  const entries = new Map<string, Entry>();
  const idle = new Set<string>();
  const evict = (): void => {
    for (const key of idle) {
      if (idle.size <= idleLimit) break;
      idle.delete(key);
      const entry = entries.get(key)!;
      entries.delete(key);
      if (entry.owned && entry.url) URL.revokeObjectURL(entry.url);
      // A render still running owns its URL once it lands; see `acquire`.
      entry.owned = false;
    }
  };
  const acquire = (image: ImageRef): Thumbnail => {
    const key = image.data;
    let entry = entries.get(key);
    if (!entry) {
      if (!supported()) {
        const url = dataUrl(image);
        entry = { url, ready: Promise.resolve(url), users: 0, owned: false };
      } else {
        const made: Entry = { url: null, ready: Promise.resolve(''), users: 0, owned: true };
        made.ready = render(image).then(
          (blob) => {
            const url = URL.createObjectURL(blob);
            // Evicted before it finished: nobody can reach this URL any more.
            if (!made.owned) URL.revokeObjectURL(url);
            made.url = url;
            return url;
          },
          () => {
            made.owned = false;
            made.url = dataUrl(image);
            return made.url;
          },
        );
        entry = made;
      }
      entries.set(key, entry);
    }
    idle.delete(key);
    entry.users++;
    return entry;
  };
  const release = (image: ImageRef): void => {
    const entry = entries.get(image.data);
    if (!entry || --entry.users > 0) return;
    idle.add(image.data);
    evict();
  };
  return { acquire, release, size: (): number => entries.size };
};

export const thumbnails = createThumbnails();

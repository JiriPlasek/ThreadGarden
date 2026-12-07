import { describe, expect, it } from 'vitest';
import { imageSize } from '../../src/lib/components/composer/image-size';

const bytes = (...parts: (number[] | string)[]): Uint8Array =>
  new Uint8Array(
    parts.flatMap((part) =>
      typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part,
    ),
  );

describe('image size from the header', () => {
  it('reads PNG and GIF', () => {
    const png = bytes([0x89], 'PNG\r\n\x1a\n', [0, 0, 0, 13], 'IHDR', [0, 0, 7, 128, 0, 0, 0, 200]);
    expect(imageSize(png)).toEqual({ width: 1920, height: 200 });
    expect(imageSize(bytes('GIF89a', [0x80, 0x07, 0xc8, 0]))).toEqual({ width: 1920, height: 200 });
  });

  it('reads each WebP flavour', () => {
    const riff = (chunk: string, body: number[]) =>
      bytes('RIFF', [0, 0, 0, 0], 'WEBP', chunk, body);
    // Lossy: size after the frame tag and start code.
    expect(imageSize(riff('VP8 ', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x80, 0x07, 0xc8, 0x00]))).toEqual(
      { width: 1920, height: 200 },
    );
    // Lossless: 14-bit sizes minus one, packed after the signature byte.
    const w = 1919;
    const h = 199;
    expect(
      imageSize(
        riff('VP8L', [
          0,
          0,
          0,
          0,
          0x2f,
          w & 0xff,
          ((w >> 8) & 0x3f) | ((h & 0x03) << 6),
          (h >> 2) & 0xff,
          (h >> 10) & 0x0f,
        ]),
      ),
    ).toEqual({ width: 1920, height: 200 });
    // Extended: 24-bit sizes minus one.
    expect(imageSize(riff('VP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0x7f, 0x07, 0, 0xc7, 0, 0]))).toEqual({
      width: 1920,
      height: 200,
    });
  });

  it('finds a JPEG frame past the segments before it', () => {
    const jpeg = bytes(
      [0xff, 0xd8],
      [0xff, 0xe0, 0, 4, 0, 0],
      [0xff, 0xc2, 0, 17, 8, 0, 200, 7, 128, 3],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    );
    expect(imageSize(jpeg)).toEqual({ width: 1920, height: 200 });
  });

  it('gives up on anything else', () => {
    expect(imageSize(bytes('tile'))).toBeNull();
    expect(imageSize(new Uint8Array())).toBeNull();
  });
});

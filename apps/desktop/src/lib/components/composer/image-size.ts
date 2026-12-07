/**
 * An image's stored width and height read from its header, without decoding it:
 * PNG, GIF, WebP and JPEG, the formats screenshots and pasted images come in.
 * Null for anything else or a header it cannot read. JPEG EXIF rotation is not
 * applied: callers must not rely on which side is which.
 */
export const imageSize = (bytes: Uint8Array): { width: number; height: number } | null => {
  const at = (i: number): number => bytes[i] ?? 0;
  const be16 = (i: number): number => (at(i) << 8) | at(i + 1);
  const le16 = (i: number): number => at(i) | (at(i + 1) << 8);
  const le24 = (i: number): number => le16(i) | (at(i + 2) << 16);
  const ascii = (i: number, text: string): boolean =>
    [...text].every((c, k) => at(i + k) === c.charCodeAt(0));
  const found = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : null;

  if (ascii(0, '\x89PNG') && ascii(12, 'IHDR'))
    return found(be16(16) * 65536 + be16(18), be16(20) * 65536 + be16(22));
  if (ascii(0, 'GIF8')) return found(le16(6), le16(8));
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) {
    if (ascii(12, 'VP8 ')) return found(le16(26) & 0x3fff, le16(28) & 0x3fff);
    if (ascii(12, 'VP8L'))
      return found(
        1 + (((at(22) & 0x3f) << 8) | at(21)),
        1 + (((at(24) & 0x0f) << 10) | (at(23) << 2) | ((at(22) & 0xc0) >> 6)),
      );
    if (ascii(12, 'VP8X')) return found(1 + le24(24), 1 + le24(27));
    return null;
  }
  if (at(0) === 0xff && at(1) === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (at(i) !== 0xff) return null;
      const marker = at(i + 1);
      // Fill bytes, and markers that carry no length.
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2;
        continue;
      }
      // Start of frame (any coding but DHT, JPG and DAC, which share the range).
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return found(be16(i + 7), be16(i + 5));
      i += 2 + be16(i + 2);
    }
  }
  return null;
};

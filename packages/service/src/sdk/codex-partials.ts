/** Text of a Codex item still running (tool output, reasoning summary), shown as it grows. */

/** Shown first when a running tool's output is longer than the UI keeps. */
export const OUTPUT_CUT_MARKER = '[Earlier output cut: showing the newest output]\n';
/**
 * The newest output characters a running tool shows. With the marker it stays
 * under the normalizer's result limit (20,000), which keeps a text's start.
 */
export const OUTPUT_TAIL = 19_000;
/** A running item's text is sent at most this often: each send carries all of it. */
export const PARTIAL_MS = 100;

/**
 * The newest `max` characters of a growing text. Appending is amortized O(1)
 * per character: chunks are joined and trimmed only once they reach twice
 * `max`, or when the text is read.
 */
export class TailText {
  private chunks: string[] = [];
  private length = 0;
  private cut = false;
  constructor(private readonly max: number) {}

  append(text: string): void {
    if (!text) return;
    this.chunks.push(text);
    this.length += text.length;
    if (this.length > 2 * this.max) this.join();
  }

  private join(): string {
    const all = this.chunks.join('');
    const tail = all.length > this.max ? all.slice(-this.max) : all;
    if (tail.length < all.length) this.cut = true;
    this.chunks = [tail];
    this.length = tail.length;
    return tail;
  }

  /** The text kept, after a marker when its start was cut. */
  text(): string {
    const tail = this.join();
    return this.cut ? `${OUTPUT_CUT_MARKER}${tail}` : tail;
  }
}

/** A reasoning summary's parts, by index; joined only when the summary is read. */
export class SummaryText {
  private parts = new Map<number, string[]>();

  append(index: number, text: string): void {
    const part = this.parts.get(index);
    if (part) part.push(text);
    else this.parts.set(index, [text]);
  }

  text(): string {
    return [...this.parts]
      .sort(([a], [b]) => a - b)
      .map(([, chunks]) => chunks.join(''))
      .join('\n');
  }
}

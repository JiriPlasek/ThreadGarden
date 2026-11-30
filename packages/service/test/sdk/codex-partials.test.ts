import { describe, expect, it } from 'vitest';
import {
  OUTPUT_CUT_MARKER,
  OUTPUT_TAIL,
  SummaryText,
  TailText,
} from '../../src/sdk/codex-partials.js';
import { RESULT_TEXT_LIMIT } from '../../src/chat/normalize.js';

describe('running Codex item text', () => {
  it('keeps the newest output, marked as cut, within what the UI shows', () => {
    const text = new TailText(OUTPUT_TAIL);
    text.append('short');
    expect(text.text()).toBe('short');
    // 2 MB in 10-character deltas: each append stays cheap, the text stays bounded.
    const started = performance.now();
    for (let i = 0; i < 200_000; i++) text.append(`${String(i).padStart(9, '0')}\n`);
    expect(performance.now() - started).toBeLessThan(2_000);
    const shown = text.text();
    expect(shown.startsWith(OUTPUT_CUT_MARKER)).toBe(true);
    expect(shown.endsWith('000199999\n')).toBe(true);
    expect(shown.length).toBe(OUTPUT_CUT_MARKER.length + OUTPUT_TAIL);
    expect(shown.length).toBeLessThanOrEqual(RESULT_TEXT_LIMIT);
  });

  it('joins a reasoning summary by part index, whatever order the parts arrive in', () => {
    const summary = new SummaryText();
    summary.append(1, 'second ');
    summary.append(0, 'first');
    summary.append(1, 'part');
    expect(summary.text()).toBe('first\nsecond part');
  });
});

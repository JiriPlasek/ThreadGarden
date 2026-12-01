import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/svelte';
import AttachmentPreview from '../../src/lib/components/composer/AttachmentPreview.svelte';
import { previewText } from '../../src/lib/components/composer/preview-text';

const lines = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

describe('paste preview text', () => {
  it('shows a short paste whole', () => {
    expect(previewText(lines(3), 3)).toEqual({ shown: lines(3), more: null });
  });

  it('stops after the line limit and says how many lines are left', () => {
    expect(previewText(lines(10), 4)).toEqual({ shown: lines(4), more: '… 6 more lines' });
    expect(previewText(lines(5), 4).more).toBe('… 1 more line');
  });

  it('stops at the character limit, counting characters when no whole line is left', () => {
    expect(previewText('x'.repeat(50), 10, 20)).toEqual({
      shown: 'x'.repeat(20),
      more: '… 30 more characters',
    });
    expect(previewText(`${'x'.repeat(30)}\nend`, 10, 20)).toEqual({
      shown: 'x'.repeat(20),
      more: '… 1 more line',
    });
  });

  it('renders only the capped part of a huge paste on hover', () => {
    const huge = lines(1000);
    render(AttachmentPreview, { text: huge, label: 'Paste #1', left: 0, top: 0 });
    const preview = document.querySelector('[data-attachment-preview]')!;
    // The note closes the scrolled text, where the reader reaches the cut.
    expect(preview.querySelector('pre')!.textContent).toBe(`${lines(400)}… 600 more lines`);
  });
});

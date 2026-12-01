import { setEditorSelection } from '../../src/lib/components/composer/editor';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pasteBlocks } from '@threadgarden/protocol';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import { LOCAL } from '../layout/harness';
import { fill, renderChat, SID } from './helpers';

beforeEach(() => {
  // jsdom does not load the image data used by preview interaction tests.
  vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
  // jsdom has no layout; preview visibility now follows the anchor's actual bounds.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(10, 350, 100, 20),
  );
});
afterEach(() => vi.restoreAllMocks());

const paste = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
const pasteText = async (el: HTMLDivElement, text = paste) => {
  await fireEvent.paste(el, { clipboardData: { files: [], items: [], getData: () => text } });
};
const pasteImage = async (el: HTMLDivElement) => {
  const image = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
  await fireEvent.paste(el, { clipboardData: { files: [image], items: [] } });
};

describe('attachment tags in the composer', () => {
  it('shows paste tiles alongside badges and restores a removed tile with undo', async () => {
    const { composer } = await renderChat();
    await pasteText(composer());
    const tiles = screen.getByRole('list', { name: 'Attached pasted text' });
    expect(within(tiles).getByRole('button', { name: 'Preview pasted text 1' })).toBeTruthy();
    expect(composer().textContent).toBe('[Pasted text #1 +40 lines]');
    await userEvent.click(within(tiles).getByRole('button', { name: 'Remove pasted text 1' }));
    expect(composer().textContent).toBe('');
    expect(screen.queryByRole('list', { name: 'Attached pasted text' })).toBeNull();
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() =>
      expect(screen.getByRole('list', { name: 'Attached pasted text' })).toBeTruthy(),
    );
    expect(composer().textContent).toBe('[Pasted text #1 +40 lines]');
  });

  it('keeps an IME composition intact and undoes it as one edit', async () => {
    const { composer } = await renderChat();
    await fill(composer(), 'before ');
    await fireEvent.compositionStart(composer());
    for (const value of ['before n', 'before ni', 'before 日本']) {
      await fireEvent(
        composer(),
        new InputEvent('beforeinput', {
          inputType: 'insertCompositionText',
          isComposing: true,
          bubbles: true,
        }),
      );
      composer().textContent = value;
      setEditorSelection(composer(), value.length);
      await fireEvent.input(composer(), { isComposing: true });
    }
    await fireEvent.compositionEnd(composer());
    expect(composer().textContent).toBe('before 日本');
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(composer().textContent).toBe('before ');
  });

  it('deletes a chip whole when the keyboard sends only a delete input, as Gboard does', async () => {
    const { composer } = await renderChat();
    await pasteImage(composer());
    await waitFor(() => expect(composer().textContent).toBe('[Image #1]'));
    setEditorSelection(composer(), '[Image #1]'.length);
    // Android keyboards send keydown "Unidentified", then the delete as an input type.
    const backspace = new InputEvent('beforeinput', {
      inputType: 'deleteContentBackward',
      bubbles: true,
      cancelable: true,
    });
    await fireEvent(composer(), backspace);
    expect(backspace.defaultPrevented).toBe(true);
    expect(composer().textContent).toBe('');
  });

  it('edits a scheduled paste with its image and restores the previous draft', async () => {
    const wire = `<pasted_content id="abcd">\n${paste}\n</pasted_content id="abcd">\n\n[Image #2]`;
    const scheduled = {
      id: 'x1',
      sessionId: SID,
      text: wire,
      imageCount: 1,
      sendAt: Date.now() + 3600000,
      createdAt: Date.now(),
      state: 'pending',
      afterLimitReset: false,
      rescheduled: false,
    };
    const { composer, server } = await renderChat({
      configure: (s) => {
        s.handlers['scheduled.list'] = () => ({ items: [scheduled] });
        s.handlers['scheduled.get'] = () => ({
          ...scheduled,
          images: [{ mediaType: 'image/png', data: 'YWJj', number: 2 }],
        });
        s.handlers['scheduled.update'] = () => scheduled;
      },
    });
    await pasteText(composer(), 'x'.repeat(801));
    const draft = composer().textContent;
    const list = await screen.findByRole('region', { name: 'Scheduled messages' });
    expect(list.textContent).not.toContain('<pasted_content');
    await userEvent.click(within(list).getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(composer().textContent).toContain('[Image #2]'));
    expect(composer().textContent).toContain('[Pasted text #1 +40 lines]');
    await userEvent.click(screen.getByRole('button', { name: 'Save scheduled message' }));
    await waitFor(() => expect(server.calls('scheduled.update')).toHaveLength(1));
    const sent = server.calls('scheduled.update')[0]!.params as { text: string; images: unknown[] };
    expect(pasteBlocks(sent.text)[0]?.text).toBe(paste);
    expect(sent.images).toEqual([{ mediaType: 'image/png', data: 'YWJj', number: 2 }]);
    await waitFor(() => expect(composer().textContent).toBe(draft));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    expect(
      pasteBlocks((server.calls('chat.send')[0]!.params as { text: string }).text)[0]?.text,
    ).toBe('x'.repeat(801));
  });

  it('inserts a long paste at the caret, previews it, and expands it on send', async () => {
    const { composer, server } = await renderChat();
    await fill(composer(), 'before after');
    setEditorSelection(composer(), 7);
    await pasteText(composer());
    expect(composer().textContent).toBe('before [Pasted text #1 +40 lines]after');
    const badge = screen.getByRole('button', { name: '[Pasted text #1 +40 lines]' });
    await fireEvent.focusIn(badge);
    expect(screen.getByRole('tooltip').textContent).toContain('line 40');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    const sent = server.calls('chat.send')[0]!.params as { text: string };
    expect(pasteBlocks(sent.text)[0]?.text).toBe(paste);
    expect(sent.text.startsWith('before \n\n<pasted_content')).toBe(true);
    expect(sent.text.endsWith('\n\nafter')).toBe(true);
    await waitFor(() => expect(composer().textContent).toBe(''));
  });

  it('keeps images and pastes on remount and retains removed attachments for undo', async () => {
    const { composer, server, view, context } = await renderChat();
    await pasteImage(composer());
    await waitFor(() => expect(composer().textContent).toBe('[Image #1]'));
    await pasteText(composer());
    const value = composer().textContent;
    view.unmount();
    const next = render(ChatView, {
      props: { ref: { machineId: LOCAL, sessionId: SID } },
      context,
    });
    const box = screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
    await waitFor(() => expect(box.textContent).toBe(value));
    expect(screen.getByRole('list', { name: 'Attached images' })).toBeTruthy();
    await fill(box, 'edited');
    expect(screen.queryByRole('list', { name: 'Attached images' })).toBeNull();
    await fill(box, value);
    expect(screen.getByRole('list', { name: 'Attached images' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Remove image 1' }));
    expect(box.textContent).not.toContain('[Image #1]');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    const sent = server.calls('chat.send')[0]!.params as { text: string; images?: unknown[] };
    expect(pasteBlocks(sent.text)[0]?.text).toBe(paste);
    expect(sent.images ?? []).toEqual([]);
    next.unmount();
  });

  it('keeps pastes and images in a draft across a fresh app state', async () => {
    type DraftSet = { text: string; images?: { number?: number }[] };
    const first = await renderChat();
    await pasteImage(first.composer());
    await waitFor(() => expect(first.composer().textContent).toBe('[Image #1]'));
    await pasteText(first.composer());
    first.view.unmount();
    await waitFor(() => expect(first.server.calls('drafts.set').length).toBeGreaterThan(0));
    const sets = first.server.calls('drafts.set').map((c) => c.params as DraftSet);
    const saved = sets.at(-1)!;
    expect(pasteBlocks(saved.text)[0]?.text).toBe(paste);
    // The image went with the first write that had it, and only then.
    const withImages = sets.filter((s) => s.images !== undefined);
    expect(withImages).toHaveLength(1);
    expect(withImages[0]!.images).toEqual([expect.objectContaining({ number: 1 })]);
    const second = await renderChat({
      configure: (s) => {
        s.handlers['drafts.get'] = () => ({ text: saved.text, images: withImages[0]!.images });
      },
    });
    await waitFor(() =>
      expect(second.composer().textContent).toContain('[Pasted text #1 +40 lines]'),
    );
    expect(second.composer().textContent).toContain('[Image #1]');
    expect(screen.getByRole('list', { name: 'Attached images' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(second.server.calls('chat.send')).toHaveLength(1));
    const sent = second.server.calls('chat.send')[0]!.params as DraftSet;
    expect(sent.images).toEqual([expect.objectContaining({ number: 1 })]);
  });
});

describe('sent attachment badges', () => {
  it('keeps legacy plain text, raw pastes and untagged image thumbnails readable', async () => {
    const original = `Old message\n${'raw pasted log line\n'.repeat(20)}end`;
    await renderChat({
      items: [
        {
          kind: 'user',
          id: 'legacy',
          ts: 0,
          text: original,
          images: [
            { mediaType: 'image/png', data: 'YWJj' },
            { mediaType: 'image/png', data: 'ZGVm' },
          ],
        },
      ],
    });
    const messages = screen.getByLabelText('Messages');
    expect(messages.textContent).toContain(original);
    // An old message without positional tags keeps both pictures, as large as before:
    // nothing else shows them, so they are not hover-to-see tiles.
    const pictures = within(messages).getAllByRole('img', { name: 'Attached image' });
    expect(pictures).toHaveLength(2);
    for (const picture of pictures) expect(picture.classList).toContain('max-h-32');
    expect(within(messages).queryByRole('button', { name: /Preview image/ })).toBeNull();
    expect(within(messages).queryByRole('button', { name: /Pasted text|Image #/ })).toBeNull();
  });
  it('shows an image on the tag it was sent with and pins a pasted-text preview on click', async () => {
    await renderChat({
      items: [
        {
          kind: 'user',
          id: 'u1',
          ts: 0,
          text: `compare [Image #1] with [Image #2]\n\n<pasted_content id="abcd">\n${paste}\n</pasted_content id="abcd">\n\n`,
          images: [{ mediaType: 'image/png', data: 'YWJj', number: 2 }],
        },
      ],
    });
    const messages = screen.getByLabelText('Messages');
    expect(within(messages).queryByRole('button', { name: '[Image #1]' })).toBeNull();
    expect(within(messages).getByRole('img', { name: 'Attached image 2' })).toBeTruthy();
    // Each attachment is one tab stop: the inline badge; its tile is a mouse shortcut.
    expect(within(messages).getByRole('button', { name: 'Preview image 2' }).tabIndex).toBe(-1);
    expect(within(messages).getByRole('button', { name: 'Preview pasted text 1' }).tabIndex).toBe(
      -1,
    );
    expect(within(messages).getByRole('button', { name: '[Image #2]' }).tabIndex).toBe(0);
    const tiles = within(messages).getByRole('list', { name: 'Attached pasted text' });
    await userEvent.click(within(tiles).getByRole('button', { name: 'Preview pasted text 1' }));
    expect(screen.getByRole('tooltip').textContent).toBe(paste);
    await userEvent.click(screen.getByRole('textbox', { name: /message/i }));
    expect(within(tiles).queryByRole('button', { name: 'Remove pasted text 1' })).toBeNull();
    const badge = within(messages).getByRole('button', { name: '[Image #2]' });
    await fireEvent.focus(badge);
    expect(within(screen.getByRole('tooltip')).getByRole('img').getAttribute('src')).toBe(
      'data:image/png;base64,YWJj',
    );
    const pasted = within(messages).getByRole('button', { name: '[Pasted text #1 +40 lines]' });
    await userEvent.click(pasted);
    await fireEvent.mouseLeave(pasted);
    expect(screen.getByRole('tooltip').textContent).toBe(paste);
    await userEvent.click(screen.getByRole('textbox', { name: /message/i }));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
  it('numbers only the images that have a number, and keeps untagged ones large', async () => {
    await renderChat({
      items: [
        {
          kind: 'user',
          id: 'mixed',
          ts: 0,
          text: 'see [Image #1]',
          images: [
            { mediaType: 'image/png', data: 'YWJj', number: 1 },
            { mediaType: 'image/png', data: 'ZGVm' },
          ],
        },
      ],
    });
    const messages = screen.getByLabelText('Messages');
    const tiles = within(messages).getByRole('list', { name: 'Attached images' });
    expect(
      within(tiles)
        .getAllByRole('img')
        .map((img) => img.getAttribute('alt')),
    ).toEqual(['Attached image 1']);
    // The text's [Image #1] is the other image: this one gets no number of its own.
    const loose = within(messages).getByRole('img', { name: 'Attached image' });
    expect(tiles.contains(loose)).toBe(false);
    expect(loose.classList).toContain('object-contain');
    expect(within(messages).getAllByText('#1')).toHaveLength(1);
  });
});

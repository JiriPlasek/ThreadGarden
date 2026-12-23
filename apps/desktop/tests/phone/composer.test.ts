import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { pushStatus, renderChat, SID } from '../interaction/helpers';
import { user } from '../chat/fixtures';
import { renderChat as renderCodexChat } from '../chat/mcp-harness';
import { emptyAttachments, expandPastes } from '../../src/lib/components/composer/tags';

vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  isPhone: true,
}));

const box = () => screen.getByRole('textbox', { name: /message/i }) as HTMLTextAreaElement;

const pasteImage = async (el: HTMLElement) => {
  const image = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
  await fireEvent.paste(el, { clipboardData: { files: [image], items: [] } });
};

describe('the composer on the phone', () => {
  it('stops the live Claude turn before clearing a goal from the phone', async () => {
    const { server } = await renderChat({ status: 'working' });
    box().value = '/goal clear';
    await fireEvent.input(box());
    await userEvent.click(screen.getByRole('button', { name: 'Stop and clear goal' }));
    await waitFor(() => expect(server.calls('chat.interrupt')).toHaveLength(1));
    pushStatus(server, 2, 'idle');
    await waitFor(() => expect(box().value).toBe(''));
    expect(server.calls('chat.send')[0]!.params).toEqual({
      messageId: expect.any(String),
      sessionId: SID,
      text: '/goal clear',
    });
  });

  it("the keyboard's Enter adds a line, and the Send button sends", async () => {
    const { app, server } = await renderChat();
    // The desktop's setting, on by default; the phone's Settings doesn't show it.
    expect(app.settings.value.enterToSend).toBe(true);
    await userEvent.type(box(), 'first line{Enter}second line');
    expect(box().value).toBe('first line\nsecond line');
    expect(server.calls('chat.send')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    expect(server.calls('chat.send')[0]!.params).toMatchObject({
      text: 'first line\nsecond line',
    });
  });
  it('Ctrl+Enter on a hardware keyboard sends', async () => {
    const { server } = await renderChat();
    await userEvent.type(box(), 'hello{Control>}{Enter}{/Control}');
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    expect(server.calls('chat.send')[0]!.params).toMatchObject({ text: 'hello' });
  });
  it('browses sent messages with a hardware keyboard until the recalled text is edited', async () => {
    await renderChat({ items: [user('first', 'First'), user('last', 'Last')] });
    box().focus();
    await userEvent.keyboard('{ArrowUp}{ArrowUp}{ArrowDown}');
    await waitFor(() => expect(box().value).toBe('Last'));
    await userEvent.type(box(), ' edited');
    expect(await fireEvent.keyDown(box(), { key: 'ArrowDown' })).toBe(true);
    expect(box().value).toBe('Last edited');
  });
  it("a recalled message's paste never takes the number of the cleared draft's", async () => {
    const lines = (word: string) =>
      Array.from({ length: 12 }, (_, i) => `${word} line ${i + 1}`).join('\n');
    const label = '[Pasted text #1 +12 lines]';
    const sent = expandPastes(`A ${label}`, {
      ...emptyAttachments(),
      pastes: { 1: { text: lines('their'), id: 'beef' } },
    });
    const { server } = await renderChat({ items: [user('a', sent)] });
    box().focus();
    await fireEvent.paste(box(), {
      clipboardData: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? lines('my') : ''),
      },
    });
    await waitFor(() => expect(box().value).toBe(label));
    box().value = '';
    await fireEvent.input(box());
    await fireEvent.keyDown(box(), { key: 'ArrowUp' });
    await waitFor(() => expect(box().value).toBe('A [Pasted text #2 +12 lines]'));
    // The platform's undo brings the draft's text back: its tag still means its own paste.
    box().value = label;
    await fireEvent.input(box());
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    const text = (server.calls('chat.send')[0]!.params as { text: string }).text;
    expect(text).toContain('my line 12');
    expect(text).not.toContain('their line');
  });
  it('is a plain textarea: tags are text, a delete next to one takes it whole', async () => {
    const { server } = await renderChat();
    expect(box()).toBeInstanceOf(HTMLTextAreaElement);
    await userEvent.type(box(), 'see ');
    await pasteImage(box());
    await waitFor(() => expect(box().value).toBe('see [Image #1]'));

    // Gboard's backspace: no Backspace key, only the delete input, and Chrome has
    // already selected the character it deletes (seen on Android 15, Chrome 124).
    box().setSelectionRange(box().value.length - 1, box().value.length);
    const backspace = new InputEvent('beforeinput', {
      inputType: 'deleteContentBackward',
      bubbles: true,
      cancelable: true,
    });
    await fireEvent(box(), backspace);
    expect(backspace.defaultPrevented).toBe(true);
    expect(box().value).toBe('see ');

    await pasteImage(box());
    await waitFor(() => expect(box().value).toBe('see [Image #2]'));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    const sent = server.calls('chat.send')[0]!.params as { text: string; images: unknown[] };
    expect(sent.text).toBe('see [Image #2]');
    expect(sent.images).toEqual([expect.objectContaining({ number: 2 })]);
  });

  it('completes /compa by touch in the Codex textarea', async () => {
    const sessionId = 'codex-11111111-2222-4333-8444-555555555555';
    const { server } = await renderCodexChat({
      sessionId,
      commands: [{ name: 'compact', description: 'Compact', argumentHint: '' }],
    });
    await userEvent.type(box(), '/compa');
    await userEvent.click(await screen.findByRole('option', { name: /compact/i }));
    expect(box().value).toBe('/compact ');
    expect(server.calls('chat.send')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() =>
      expect(server.calls('chat.send')[0]?.params).toEqual({
        messageId: expect.any(String),
        sessionId,
        text: '/compact',
      }),
    );
  });
});

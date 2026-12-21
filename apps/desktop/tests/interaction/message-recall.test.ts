import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { SHELL_CAPABILITY } from '@threadgarden/protocol';
import { expect, it, vi } from 'vitest';
import Composer from '../../src/lib/components/composer/Composer.svelte';
import { setEditorSelection } from '../../src/lib/components/composer/editor';
import {
  dropMissingImages,
  emptyAttachments,
  expandPastes,
  keepNumbers,
  restoreMessage,
} from '../../src/lib/components/composer/tags';
import { shortcut } from '../../src/lib/shortcuts';
import { user, text } from '../chat/fixtures';
import { renderChat as renderShellChat } from '../chat/mcp-harness';
import { LOCAL, setup, summary } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import { CWD, fill, pushItems, renderChat, SID } from './helpers';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

/**
 * Presses `key` in the box; true when the composer took it (the default was
 * prevented). First lets a recall still finishing (the text shows before it
 * ends) end, as a person's next key press would.
 */
const press = async (box: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  return !(await fireEvent.keyDown(box, { key, ...init }));
};
const undo = (box: HTMLElement) => press(box, 'z', { ctrlKey: true });

it('browses sent messages backwards and forwards, returning to the empty composer', async () => {
  const { composer, server } = await renderChat({
    items: [user('first', 'First message'), text('reply', 'Answer'), user('last', 'Last message')],
  });
  composer().focus();
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('Last message'));
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('First message'));
  await userEvent.keyboard('{ArrowUp}');
  expect(composer().textContent).toBe('First message');
  await userEvent.keyboard('{ArrowDown}');
  expect(composer().textContent).toBe('Last message');
  await userEvent.keyboard('{ArrowDown}');
  expect(composer().textContent).toBe('');
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('preserves drafts and stops browsing as soon as a recalled message is edited', async () => {
  const { composer } = await renderChat({ items: [user('old', 'Older'), user('new', 'Newer')] });
  await fill(composer(), 'My\nunfinished draft');
  expect(await fireEvent.keyDown(composer(), { key: 'ArrowUp' })).toBe(true);
  expect(composer().textContent).toBe('My\nunfinished draft');
  await fill(composer(), '');
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('Newer'));
  await fill(composer(), 'Edited newer');
  expect(await fireEvent.keyDown(composer(), { key: 'ArrowUp' })).toBe(true);
  expect(await fireEvent.keyDown(composer(), { key: 'ArrowDown' })).toBe(true);
  expect(composer().textContent).toBe('Edited newer');
});

it('resends the original text, pasted content and images', async () => {
  const image = { mediaType: 'image/png', data: 'AAAA', number: 3 };
  const original = `Check this [Image #3]\n${'Pasted source line\n'.repeat(100)}End`;
  const { composer, server } = await renderChat({
    items: [user('sent', original, { images: [image] })],
  });
  composer().focus();
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toContain('[Image #3]'));
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
  expect(server.calls('chat.send')[0]!.params).toEqual({
    messageId: expect.any(String),
    sessionId: SID,
    text: original,
    images: [image],
  });
  expect(composer().textContent).toBe('');
});

it('skips subagent messages and Threadgarden move notes, and loads older pages on demand', async () => {
  const { app, composer, server } = await renderChat({
    items: [
      user('newest', 'Newest'),
      user('child', 'Subagent prompt', { parentToolUseId: 'agent' }),
      user('move', '[Threadgarden] This chat moved from A to B.'),
    ],
    configure: (server) => {
      server.handlers['chat.older'] = () => ({ items: [user('older', 'Older')], hasMore: false });
    },
  });
  app.chats.get(SID)!.hasMore = true;
  composer().focus();
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('Newest'));
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('Older'));
  expect(server.calls('chat.older').length).toBeGreaterThan(0);
});

it('does not overwrite typing when an older page finishes loading', async () => {
  let finish!: (value: unknown) => void;
  const { app, composer, server } = await renderChat({
    items: [user('latest', 'Latest')],
    configure: (server) => {
      server.handlers['chat.older'] = () =>
        new Promise((resolve) => {
          finish = resolve;
        });
    },
  });
  composer().focus();
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('Latest'));
  app.chats.get(SID)!.hasMore = true;
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(server.calls('chat.older')).toHaveLength(1));
  await fill(composer(), 'Keep what I typed');
  finish({ items: [user('old', 'Old')], hasMore: false });
  await waitFor(() => expect(app.chats.get(SID)!.loadingOlder).toBe(false));
  expect(composer().textContent).toBe('Keep what I typed');
});

it('keeps browsing stable when a new user message arrives', async () => {
  const { composer, server } = await renderChat({ items: [user('a', 'A'), user('b', 'B')] });
  composer().focus();
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('B'));
  pushItems(server, 2, [user('c', 'C')]);
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('A'));
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
  await waitFor(() => expect(composer().textContent).toBe('C'));
});

it('inside a multi-line recalled message the arrows move the caret; from the edge lines they browse', async () => {
  const multi = 'line one\nline two\nline three';
  const { composer } = await renderChat({ items: [user('old', 'Older'), user('multi', multi)] });
  composer().focus();
  expect(await press(composer(), 'ArrowUp')).toBe(true);
  await waitFor(() => expect(composer().textContent).toBe(multi));
  // The caret is at the end, on the last line: Up moves it up a line, natively.
  expect(await press(composer(), 'ArrowUp')).toBe(false);
  // Moving the caret is not editing: still browsing, and Down from the middle line stays.
  setEditorSelection(composer(), 'line one\nli'.length);
  await fireEvent.keyUp(composer(), { key: 'ArrowLeft' });
  expect(await press(composer(), 'ArrowDown')).toBe(false);
  expect(composer().textContent).toBe(multi);
  // From the first line, Up goes older.
  setEditorSelection(composer(), 3);
  expect(await press(composer(), 'ArrowUp')).toBe(true);
  await waitFor(() => expect(composer().textContent).toBe('Older'));
  expect(await press(composer(), 'ArrowDown')).toBe(true);
  await waitFor(() => expect(composer().textContent).toBe(multi));
  // A selection is not a caret on an edge line.
  setEditorSelection(composer(), 0, 4);
  expect(await press(composer(), 'ArrowUp')).toBe(false);
  // Down from the last line, past the newest: the empty box again.
  setEditorSelection(composer(), multi.length);
  expect(await press(composer(), 'ArrowDown')).toBe(true);
  await waitFor(() => expect(composer().textContent).toBe(''));
});

it('a cleared draft survives an accidental Up: Ctrl+Z undoes the recall, then the clearing', async () => {
  const pasted = Array.from({ length: 12 }, (_, i) => `pasted line ${i + 1}`).join('\n');
  // The recalled message has a paste #1 of its own, with the very same label.
  const theirs = Array.from({ length: 12 }, (_, i) => `their line ${i + 1}`).join('\n');
  const label = '[Pasted text #1 +12 lines]';
  const sentA = expandPastes(`A ${label}`, {
    ...emptyAttachments(),
    pastes: { 1: { text: theirs, id: 'beef' } },
  });
  const { composer, server } = await renderChat({ items: [user('a', sentA), user('b', 'B')] });
  await fill(composer(), 'My long draft ');
  fireEvent.paste(composer(), {
    clipboardData: {
      files: [],
      items: [],
      getData: (type: string) => (type === 'text/plain' ? pasted : ''),
    },
  });
  const draft = 'My long draft [Pasted text #1 +12 lines]';
  await waitFor(() => expect(composer().textContent).toBe(draft));
  await fill(composer(), '');
  expect(await press(composer(), 'ArrowUp')).toBe(true);
  await waitFor(() => expect(composer().textContent).toBe('B'));
  expect(await press(composer(), 'ArrowUp')).toBe(true);
  await waitFor(() => expect(composer().textContent).toBe(`A ${label}`));
  // The whole browse is one undo step.
  expect(await undo(composer())).toBe(true);
  expect(composer().textContent).toBe('');
  expect(await undo(composer())).toBe(true);
  expect(composer().textContent).toBe(draft);
  // The draft's own paste came back with it, not the recalled message's.
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
  const sent = (server.calls('chat.send')[0]!.params as { text: string }).text;
  expect(sent).toContain('pasted line 12');
  expect(sent).not.toContain('their line');
});

it('Down past the newest puts the box back, and the cleared draft is still one Ctrl+Z away', async () => {
  const { composer } = await renderChat({ items: [user('a', 'A'), user('b', 'B')] });
  await fill(composer(), 'Unsent thoughts');
  await fill(composer(), '');
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('B'));
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('A'));
  await press(composer(), 'ArrowDown');
  await waitFor(() => expect(composer().textContent).toBe('B'));
  await press(composer(), 'ArrowDown');
  await waitFor(() => expect(composer().textContent).toBe(''));
  expect(await undo(composer())).toBe(true);
  expect(composer().textContent).toBe('Unsent thoughts');
});

it("a recalled message whose images weren't kept loses their tags and says so", async () => {
  const { composer, server } = await renderChat({
    items: [user('m', 'See [Image #1] here', { imageCount: 1 } as Parameters<typeof user>[2])],
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('See here'));
  expect((await screen.findByRole('status', { name: 'Command notice' })).textContent?.trim()).toBe(
    "Images from this message aren't available.",
  );
  // Undoing the recall takes its note away too.
  expect(await undo(composer())).toBe(true);
  expect(composer().textContent).toBe('');
  expect(screen.queryByRole('status', { name: 'Command notice' })).toBeNull();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('See here'));
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
  expect(server.calls('chat.send')[0]!.params).toEqual({
    messageId: expect.any(String),
    sessionId: SID,
    text: 'See here',
  });
});

it('drops only the image tags with no image behind them', () => {
  const { text, attachments } = restoreMessage('[Image #1] and [Image #2] then [Image #3]', [
    { mediaType: 'image/png', data: 'AAAA', number: 2 },
  ]);
  expect(dropMissingImages(text, attachments)).toEqual({
    text: 'and [Image #2] then',
    dropped: 2,
  });
});

it('one Up never pages through the whole history looking for a message no longer listed', async () => {
  let page = 0;
  const { app, composer } = await renderChat({
    items: [user('a', 'A')],
    configure: (s) => {
      s.handlers['chat.older'] = () => ({ items: [text(`older-${++page}`)], hasMore: true });
    },
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('A'));
  // The chat was reloaded meanwhile: its list starts over without the recalled message.
  const chat = app.chats.get(SID)!;
  chat.items = [text('fresh')];
  chat.hasMore = true;
  await press(composer(), 'ArrowUp');
  // Every page says there is more: unbounded, this Up would never finish.
  await waitFor(() => expect(screen.getByText('No older sent messages')).toBeTruthy());
  expect(composer().textContent).toBe('A');
});

it('the suggested reply comes back when browsing returns to the empty box', async () => {
  const { composer, server } = await renderChat({ items: [user('a', 'A')] });
  server.push('chat.status', {
    sessionId: SID,
    seq: 2,
    status: 'idle',
    promptSuggestion: { id: 'prediction-2', text: 'Run the tests' },
  });
  await screen.findByRole('button', { name: 'Tab to accept suggestion' });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('A'));
  expect(screen.queryByRole('button', { name: 'Tab to accept suggestion' })).toBeNull();
  await press(composer(), 'ArrowDown');
  await waitFor(() => expect(composer().textContent).toBe(''));
  expect(await screen.findByRole('button', { name: 'Tab to accept suggestion' })).toBeTruthy();
});

it('says which sent message the box shows, and lists the keys among the shortcuts', async () => {
  const { composer } = await renderChat({ items: [user('a', 'A'), user('b', 'B')] });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(screen.getByText('Your last sent message')).toBeTruthy());
  await press(composer(), 'ArrowUp');
  const status = await screen.findByText('Sent message 2 from the latest');
  expect(status.getAttribute('aria-live')).toBe('polite');
  expect(shortcut('composer-recall-older').combos).toEqual([['Up']]);
  expect(shortcut('composer-recall-newer').combos).toEqual([['Down']]);
});

it('Escape still closes a picker while the box is disabled', async () => {
  const env = await setup((s) => {
    s.handlers['files.suggest'] = () => [{ path: 'src/app.ts', kind: 'file' }];
  });
  const view = render(Composer, {
    props: { draftKey: 'd1', cwd: CWD, commandScope: { cwd: CWD }, onSubmit: async () => true },
    context: env.context,
  });
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLDivElement;
  await fill(box, '@sr');
  await screen.findByRole('listbox');
  await view.rerender({ disabled: true });
  expect(await press(box, 'Escape')).toBe(true);
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
});

const openWith = (sessionId: string, items: ReturnType<typeof user>[]) => () => ({
  summary: summary(sessionId, { status: 'idle', live: true, cwd: CWD }),
  header: {},
  items,
  hasMore: false,
  seq: 1,
});

it('a recalled ! command runs again where commands run', async () => {
  const { server } = await renderShellChat({
    capabilities: ['remote', SHELL_CAPABILITY],
    configure: (s) => {
      s.handlers['chat.open'] = openWith('s1', [user('cmd', '! git status')]);
      s.handlers['shell.start'] = (p) => ({
        runId: 'r1',
        sessionId: 's1',
        command: (p as { command: string }).command,
        cwd: CWD,
        cols: 100,
        rows: 24,
        startedAt: Date.now(),
        state: 'running',
      });
    },
  });
  const box = () => screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  box().focus();
  await press(box(), 'ArrowUp');
  await waitFor(() => expect(box().closest('[data-command-mode]')).not.toBeNull());
  expect(
    await screen.findByText('Your last sent message, a ! command: Enter runs it'),
  ).toBeTruthy();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(server.calls('shell.start')).toHaveLength(1));
  expect((server.calls('shell.start')[0]!.params as { command: string }).command).toBe(
    'git status',
  );
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('a recalled ! message goes out as text in a chat without commands (Codex)', async () => {
  const { server } = await renderShellChat({
    sessionId: 'codex-1',
    capabilities: ['remote', SHELL_CAPABILITY],
    configure: (s) => {
      s.handlers['chat.open'] = openWith('codex-1', [user('cmd', '! ls')]);
    },
  });
  const box = () => screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  box().focus();
  await press(box(), 'ArrowUp');
  await waitFor(() => expect(box().textContent).toBe('! ls'));
  expect(box().closest('[data-command-mode]')).toBeNull();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
  expect((server.calls('chat.send')[0]!.params as { text: string }).text).toBe('! ls');
  expect(server.calls('shell.start')).toHaveLength(0);
});

it('a recalled / command is announced as one', async () => {
  const { composer } = await renderChat({ items: [user('c', '/compact keep the plan')] });
  composer().focus();
  await press(composer(), 'ArrowUp');
  expect(
    await screen.findByText('Your last sent message, a / command: Enter runs it'),
  ).toBeTruthy();
});

it('the same announcement twice is still read out', async () => {
  const { composer } = await renderChat({ items: [user('a', 'A')] });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('A'));
  const region = () => screen.getByText(/^No older sent messages/);
  await press(composer(), 'ArrowUp');
  const once = (await waitFor(region)).textContent;
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(region().textContent).not.toBe(once));
});

it('Up before the saved draft has loaded waits for it instead of overwriting it', async () => {
  let answer!: (value: unknown) => void;
  const { composer, server } = await renderChat({
    items: [user('a', 'Old message')],
    configure: (s) => {
      s.handlers['drafts.get'] = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
    },
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await new Promise((r) => setTimeout(r, 20));
  expect(composer().textContent).toBe('');
  answer({ text: 'My saved draft' });
  await waitFor(() => expect(composer().textContent).toBe('My saved draft'));
  const saved = server.calls('drafts.set').map((c) => (c.params as { text: string }).text);
  expect(saved).not.toContain('Old message');
});

it('a tab switch mid-browse keeps the draft as it was, not the recalled message', async () => {
  const image = { mediaType: 'image/png', data: 'BIGIMAGE', number: 1 };
  const { composer, server, view, context } = await renderChat({
    items: [user('a', 'Look [Image #1]', { images: [image] })],
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('Look [Image #1]'));
  view.unmount();
  render(ChatView, { props: { ref: { machineId: LOCAL, sessionId: SID } }, context });
  await waitFor(() => expect(composer().textContent).toBe(''));
  for (const call of server.calls('drafts.set')) {
    const params = call.params as { text: string; images?: unknown[] };
    expect(params.text).toBe('');
    expect(params.images ?? []).toEqual([]);
  }
});

it('while browsing, what the box held is what an edit of a scheduled message keeps aside', async () => {
  const env = await setup();
  const view = render(Composer, {
    props: {
      draftKey: 'd1',
      cwd: CWD,
      commandScope: { cwd: CWD },
      onSubmit: async () => true,
      onRecallPrevious: async () => ({ id: 'x', text: 'Recalled' }),
    },
    context: env.context,
  });
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLDivElement;
  box.focus();
  await waitFor(() => expect(env.app.interaction.cachedDraft('d1')).toBeDefined());
  await press(box, 'ArrowUp');
  await waitFor(() => expect(box.textContent).toBe('Recalled'));
  expect((view.component as unknown as { current: () => unknown }).current()).toEqual({
    text: '',
    images: [],
  });
});

it('queued messages given back mid-browse replace the recalled message, not join it', async () => {
  const img = { mediaType: 'image/png', data: 'AAAA', number: 1 };
  const { composer, server } = await renderChat({
    status: 'working',
    items: [user('a', 'Recalled [Image #1]', { images: [img] })],
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('Recalled [Image #1]'));
  server.push('messagesReturned', {
    sessionId: SID,
    messages: [{ text: 'Queued [Image #1]', images: [{ ...img, data: 'BBBB' }] }],
  });
  await waitFor(() => expect(composer().textContent).toBe('Queued [Image #1]'));
  // The given-back image is the one in the box; the recalled one is gone.
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
  expect(server.calls('chat.send')[0]!.params).toEqual({
    messageId: expect.any(String),
    sessionId: SID,
    text: 'Queued [Image #1]',
    images: [{ ...img, data: 'BBBB' }],
  });
});

it('skips a message only images made, when its images were not kept', async () => {
  const { composer } = await renderChat({
    items: [
      user('t', 'With words'),
      user('i', '[Image #1]', { imageCount: 1 } as Parameters<typeof user>[2]),
    ],
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('With words'));
  await press(composer(), 'ArrowDown');
  await waitFor(() => expect(composer().textContent).toBe(''));
});

it('an older page that fails to load is said once, in the composer', async () => {
  const { app, composer } = await renderChat({
    items: [user('a', 'A')],
    configure: (s) => {
      s.handlers['chat.older'] = () => {
        throw new RpcFail('INTERNAL', 'boom');
      };
    },
  });
  composer().focus();
  await press(composer(), 'ArrowUp');
  await waitFor(() => expect(composer().textContent).toBe('A'));
  app.chats.get(SID)!.hasMore = true;
  await press(composer(), 'ArrowUp');
  expect((await screen.findByRole('status', { name: 'Command notice' })).textContent?.trim()).toBe(
    "Couldn't load older messages.",
  );
  expect(app.chats.get(SID)!.error).toBeNull();
  expect(composer().textContent).toBe('A');
});

it('keeps the registry numbers in use and numbers a recalled attachment around them', () => {
  const mine = { text: 'mine', id: 'aaaa' };
  const theirs = { text: 'theirs', id: 'bbbb' };
  const current = { ...emptyAttachments(), pastes: { 1: mine }, nextPaste: 2 };
  const recalled = {
    text: 'x [Pasted text #1 +1 lines]',
    attachments: { ...emptyAttachments(), pastes: { 1: theirs }, nextPaste: 2 },
  };
  const kept = keepNumbers(recalled, current);
  expect(kept.text).toBe('x [Pasted text #2 +1 lines]');
  expect(kept.attachments.pastes).toEqual({ 1: mine, 2: theirs });
  expect(kept.attachments.nextPaste).toBe(3);
});

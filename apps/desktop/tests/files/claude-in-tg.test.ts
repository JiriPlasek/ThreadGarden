import {
  FILES_CAPABILITY,
  FILES_ERRORS,
  FILES_RESOLVE_CAPABILITY,
  wrapSnippet,
  type ChatItem,
} from '@threadgarden/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_TAB } from '../../src/lib/state/workspaces.svelte';
import { PROJECT, SID, openFile, openPanel, renderChat, type Project } from './chat-harness';
import { diffs, editors, resetFakes } from './fake-editor';
import { LOCAL, summary } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

const CWD = '/work/alpha';

const call = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  over: Partial<Extract<ChatItem, { kind: 'toolCall' }>> = {},
): ChatItem => ({
  kind: 'toolCall',
  id,
  toolUseId: `tu-${id}`,
  name: `mcp__threadgarden_app__${name}`,
  input,
  status: 'ok',
  resultText: 'Shown to the user as a button.',
  parentToolUseId: null,
  ...over,
});

const text = (id: string, markdown: string): ChatItem => ({
  kind: 'assistantText',
  id,
  markdown,
  streaming: false,
});

const tabs = () => screen.getByRole('tablist', { name: 'Chat and files' });

describe('suggestion cards', () => {
  it('shows "Open path:lines" with the reason, and a click opens the file at those lines', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      items: [
        call('c1', 'suggest_open', {
          path: 'src/a.ts',
          line: 1,
          endLine: 1,
          reason: 'The constant',
        }),
      ],
    });
    const card = await screen.findByRole('button', { name: /Open src\/a\.ts:1/ });
    expect(card.textContent).toContain('The constant');
    // Nothing opened by itself.
    expect(screen.queryByRole('tablist', { name: 'Chat and files' })).toBeNull();
    await user.click(card);
    await waitFor(() => expect(within(tabs()).getByRole('tab', { name: 'a.ts' })).toBeTruthy());
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 1, to: 1 }]));
  });

  it('with the chat and a file in groups, a card opens its file in the file group', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace } = await renderChat({
      items: [call('c1', 'suggest_open', { path: 'src/a.ts', line: 1, endLine: 1 })],
    });
    workspace.open({ kind: 'file', path: 'README.md' });
    workspace.splitTab('file:README.md', 'right');
    workspace.activate(CHAT_TAB);
    await user.click(await screen.findByRole('button', { name: /Open src\/a\.ts:1/ }));
    const fileGroup = await screen.findByRole('tablist', { name: 'Chat and files, group 2' });
    await waitFor(() => expect(within(fileGroup).getByRole('tab', { name: 'a.ts' })).toBeTruthy());
    const chatGroup = screen.getByRole('tablist', { name: 'Chat and files, group 1' });
    expect(within(chatGroup).queryByRole('tab', { name: 'a.ts' })).toBeNull();
    expect(workspace.layout.groupOf('file:src/a.ts')).toBe(
      workspace.layout.groupOf('file:README.md'),
    );
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 1, to: 1 }]));
  });

  it('opens at endLine when only endLine is given, as the service tells Claude', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({ items: [call('c1', 'suggest_open', { path: 'src/a.ts', endLine: 1 })] });
    await user.click(await screen.findByRole('button', { name: /Open src\/a\.ts:1/ }));
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 1, to: 1 }]));
  });

  it('takes an absolute path inside the folder', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      items: [call('c1', 'suggest_open', { path: `${CWD}/src/b.ts`, line: 1 })],
    });
    await user.click(await screen.findByRole('button', { name: /Open src\/b\.ts:1/ }));
    await waitFor(() => expect(within(tabs()).getByRole('tab', { name: 'b.ts' })).toBeTruthy());
  });

  it("takes the folder by its real name too (a symlink, macOS's /private/var), as the service did", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const said = (what: string) =>
      `Shown to the user as a button: ${what}. It opens only if they click it.`;
    await renderChat({
      items: [
        call(
          'c1',
          'suggest_open',
          { path: `/private${CWD}/src/b.ts`, line: 1 },
          { resultText: said('Open src/b.ts:1') },
        ),
        call(
          'c2',
          'suggest_diff',
          { path: `/private${CWD}/src/a.ts` },
          { resultText: said('Open the changes to src/a.ts') },
        ),
      ],
    });
    await user.click(await screen.findByRole('button', { name: /Open src\/b\.ts:1/ }));
    await waitFor(() => expect(within(tabs()).getByRole('tab', { name: 'b.ts' })).toBeTruthy());
    await user.click(await screen.findByRole('button', { name: 'Open changes to src/a.ts' }));
    await waitFor(() => expect(diffs.at(-1)?.options.path).toBe('src/a.ts'));
  });

  it("says so when the file isn't there, and opens nothing", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({ items: [call('c1', 'suggest_open', { path: 'src/gone.ts' })] });
    await user.click(await screen.findByRole('button', { name: /Open src\/gone\.ts/ }));
    expect(await screen.findByText("Can't find src/gone.ts in this chat's folder.")).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: 'Chat and files' })).toBeNull();
  });

  it('a refused suggestion shows why, with nothing to click', async () => {
    await renderChat({
      items: [
        call(
          'c1',
          'suggest_open',
          { path: '../secret.ts' },
          { status: 'error', resultText: "../secret.ts is outside this chat's folder." },
        ),
      ],
    });
    expect(await screen.findByText(/outside this chat's folder/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Open \.\.\/secret/ })).toBeNull();
  });

  it('a diff suggestion opens the diff tab', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      items: [call('c1', 'suggest_diff', { path: 'src/a.ts', reason: 'What changed' })],
    });
    await user.click(await screen.findByRole('button', { name: /Open changes to src\/a\.ts/ }));
    await waitFor(() => expect(diffs.at(-1)?.options.path).toBe('src/a.ts'));
  });

  it('a diff suggestion with a line in its path opens the diff of that file', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({ items: [call('c1', 'suggest_diff', { path: 'src/a.ts:1' })] });
    await user.click(await screen.findByRole('button', { name: 'Open changes to src/a.ts' }));
    await waitFor(() => expect(diffs.at(-1)?.options.path).toBe('src/a.ts'));
  });
});

describe('path links', () => {
  it("a path in Claude's text opens the file; a missing one says so", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      items: [text('t1', 'See `src/b.ts:1` and src/nope.ts, or https://example.com/src/a.ts.')],
    });
    const link = await screen.findByRole('link', { name: 'src/b.ts:1' });
    expect(screen.queryByRole('link', { name: 'src/a.ts' })).toBeNull();
    await user.click(link);
    await waitFor(() => expect(within(tabs()).getByRole('tab', { name: 'b.ts' })).toBeTruthy());
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 1, to: 1 }]));

    await user.click(screen.getByRole('link', { name: 'src/nope.ts' }));
    expect(await screen.findByText("Can't find src/nope.ts in this chat's folder.")).toBeTruthy();
  });

  it("links paths in a tool's output", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      items: [
        {
          kind: 'toolCall',
          id: 'g1',
          toolUseId: 'tu-g1',
          name: 'Bash',
          input: { command: 'grep -n a src' },
          status: 'ok',
          resultText: 'src/a.ts:1:export const a = 1;',
          parentToolUseId: null,
        },
      ],
    });
    await user.click(await screen.findByRole('button', { name: /grep -n a src/ }));
    await user.click(await screen.findByRole('link', { name: 'src/a.ts:1' }));
    await waitFor(() => expect(within(tabs()).getByRole('tab', { name: 'a.ts' })).toBeTruthy());
  });
});

describe('Add to chat', () => {
  const composerBox = () => screen.getByRole('textbox', { name: 'Message' });

  it('Alt+K puts the selection in the composer as a badge, sent as a quoted block', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat();
    server.handlers['chat.send'] = () => ({});
    await openPanel(user);
    const editor = await openFile(user, 'src/a.ts');
    // An unsaved edit: what is sent is what the user sees.
    editor.selection = { from: 1, to: 2, text: 'export const a = 2;\nmore' };
    await fireEvent.keyDown(editor.textarea, {
      key: 'k',
      code: 'KeyK',
      altKey: true,
    });
    const chip = await waitFor(() => {
      const c = composerBox().querySelector('[data-kind="snippet"]');
      expect(c).toBeTruthy();
      return c!;
    });
    expect(chip.textContent).toBe('[src/a.ts:1-2]');
    // The chat is in front, its composer focused.
    expect(document.activeElement).toBe(composerBox());

    await user.keyboard('{Enter}');
    await waitFor(() => expect(server.calls('chat.send')).toHaveLength(1));
    const sent = (server.calls('chat.send')[0]!.params as { text: string }).text;
    expect(sent).toContain('src/a.ts:1-2\n```ts\nexport const a = 2;\nmore\n```');
  });

  // Turns and Timeline hide the composer and disable it: the lines would be lost there.
  it.each(['concise', 'timeline'] as const)(
    'from a chat shown as %s, switches it to Chat and adds the lines',
    async (mode) => {
      const user = userEvent.setup({ pointerEventsCheck: 0 });
      const { app, server } = await renderChat();
      server.handlers['chat.timeline'] = () => ({ blocks: [] });
      app.chats.setView(SID, mode);
      await openPanel(user);
      const editor = await openFile(user, 'src/a.ts');
      editor.selection = { from: 1, to: 1, text: 'export const a = 1;' };
      await fireEvent.keyDown(editor.textarea, { key: 'k', code: 'KeyK', altKey: true });
      await waitFor(() =>
        expect(composerBox().querySelector('[data-kind="snippet"]')?.textContent).toBe(
          '[src/a.ts:1]',
        ),
      );
      expect(app.chats.viewOf(SID)).toBe('conversation');
    },
  );

  it('shows a sent snippet in the chat as its badge, not the code', async () => {
    const snippet = { path: 'src/routes/[slug]/+page.svelte', from: 2, to: 3, text: 'SECRET_CODE' };
    await renderChat({
      items: [
        {
          kind: 'user',
          id: 'u1',
          text: `Why?\n\n${wrapSnippet('ab12', snippet)}\n\n`,
        } as ChatItem,
      ],
    });
    const badge = await screen.findByRole('button', {
      name: '[src/routes/[slug]/+page.svelte:2-3]',
    });
    expect(badge).toBeTruthy();
    expect(screen.queryByText(/SECRET_CODE/)).toBeNull();
    expect(screen.queryByText(/file_lines/)).toBeNull();
  });

  it("takes the cursor's line from the right-click menu", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat();
    await openPanel(user);
    const editor = await openFile(user, 'src/a.ts');
    await fireEvent.contextMenu(editor.textarea);
    await user.click(await screen.findByRole('menuitem', { name: /Add to chat/ }));
    await waitFor(() =>
      expect(composerBox().querySelector('[data-kind="snippet"]')?.textContent).toBe(
        '[src/a.ts:1]',
      ),
    );
  });

  it('takes either side of a diff', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      items: [call('c1', 'suggest_diff', { path: 'src/a.ts' })],
    });
    await user.click(await screen.findByRole('button', { name: /Open changes to src\/a\.ts/ }));
    await waitFor(() => expect(diffs.at(-1)).toBeTruthy());
    diffs.at(-1)!.selection = { side: 'before', from: 1, to: 1, text: 'export const a = 0;' };
    const box = document.querySelector<HTMLElement>('[data-fake-diff]')!;
    await fireEvent.keyDown(box, { key: 'k', code: 'KeyK', altKey: true });
    await waitFor(() =>
      expect(composerBox().querySelector('[data-kind="snippet"]')?.textContent).toBe(
        '[src/a.ts:1 (before)]',
      ),
    );
  });
});

describe('a linked file found by its path ending', () => {
  const RESOLVES = ['remote', FILES_CAPABILITY, FILES_RESOLVE_CAPABILITY];
  /** A monorepo: Claude named `libs/pay/` and then wrote `components/…` from there. */
  const MONOREPO: Project = {
    ...PROJECT,
    files: {
      ...PROJECT.files,
      'libs/pay/components/PaymentDetailsDialog.tsx': 'one\ntwo\nthree\n',
      'apps/web/components/Button.tsx': 'web\n',
      'libs/ui/components/Button.tsx': 'ui\n',
    },
  };
  const picker = () => screen.queryByRole('dialog', { name: 'Choose a file' });

  it('opens the one file a path ends with, at its lines', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/PaymentDetailsDialog.tsx:2-3`.')],
    });
    await user.click(
      await screen.findByRole('link', { name: 'components/PaymentDetailsDialog.tsx:2-3' }),
    );
    await waitFor(() =>
      expect(within(tabs()).getByRole('tab', { name: 'PaymentDetailsDialog.tsx' })).toBeTruthy(),
    );
    expect(editors.at(-1)?.options.path).toBe('libs/pay/components/PaymentDetailsDialog.tsx');
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 2, to: 3 }]));
    expect(server.calls('files.resolve').at(-1)?.params).toMatchObject({
      path: 'components/PaymentDetailsDialog.tsx',
    });
  });

  it('several files end that way: a picker, and the one picked opens', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx:1`.')],
    });
    await user.click(await screen.findByRole('link', { name: 'components/Button.tsx:1' }));
    await waitFor(() => expect(picker()).toBeTruthy());
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.map((o) => o.getAttribute('data-path'))).toEqual([
      'apps/web/components/Button.tsx',
      'libs/ui/components/Button.tsx',
    ]);
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(picker()).toBeNull());
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('libs/ui/components/Button.tsx'));
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 1, to: 1 }]));
  });

  it('Esc in the picker opens nothing', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx`.')],
    });
    await user.click(await screen.findByRole('link', { name: 'components/Button.tsx' }));
    await waitFor(() => expect(picker()).toBeTruthy());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(picker()).toBeNull());
    expect(screen.queryByRole('tablist', { name: 'Chat and files' })).toBeNull();
  });

  it("none: says it can't find it in the chat's folder", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({ capabilities: RESOLVES, items: [text('t1', 'See src/nope.ts.')] });
    await user.click(await screen.findByRole('link', { name: 'src/nope.ts' }));
    expect(await screen.findByText("Can't find src/nope.ts in this chat's folder.")).toBeTruthy();
  });

  it('a suggestion card for a missing path finds it the same way', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [call('c1', 'suggest_open', { path: 'components/PaymentDetailsDialog.tsx', line: 2 })],
    });
    await user.click(await screen.findByRole('button', { name: /Open components\/Payment/ }));
    await waitFor(() =>
      expect(editors.at(-1)?.options.path).toBe('libs/pay/components/PaymentDetailsDialog.tsx'),
    );
    await waitFor(() => expect(editors.at(-1)?.revealed).toEqual([{ from: 2, to: 2 }]));
  });

  it("a path that really points outside the folder still says it isn't in it", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat({
      capabilities: RESOLVES,
      items: [text('t1', 'See linked/x.ts.')],
    });
    // `linked` is a symlink to a folder elsewhere.
    server.handlers['files.list'] = () => {
      throw new RpcFail(FILES_ERRORS.outsideProject);
    };
    await user.click(await screen.findByRole('link', { name: 'linked/x.ts' }));
    expect(await screen.findByText("linked/x.ts isn't in this chat's folder.")).toBeTruthy();
    expect(server.calls('files.resolve')).toEqual([]);
  });

  it("a machine without files-resolve can't find it, and is never asked", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat({
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx`.')],
    });
    await user.click(await screen.findByRole('link', { name: 'components/Button.tsx' }));
    expect(
      await screen.findByText("Can't find components/Button.tsx in this chat's folder."),
    ).toBeTruthy();
    expect(server.calls('files.resolve')).toEqual([]);
  });

  it('Esc in the picker puts the focus back on the link', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx`.')],
    });
    const link = await screen.findByRole('link', { name: 'components/Button.tsx' });
    await user.click(link);
    await waitFor(() => expect(picker()).toBeTruthy());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('listbox')));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(picker()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(link));
  });

  it('more files than it lists: says how many more, and to use quick open', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx`.')],
    });
    server.handlers['files.resolve'] = () => ({
      matches: ['apps/web/components/Button.tsx', 'libs/ui/components/Button.tsx'],
      more: 7,
    });
    await user.click(await screen.findByRole('link', { name: 'components/Button.tsx' }));
    await waitFor(() => expect(picker()).toBeTruthy());
    expect(within(picker()!).getByText('7 more: use Ctrl+P')).toBeTruthy();
  });

  it("a slow link's answer never lands over a later click's", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx` and `components/PaymentDetailsDialog.tsx`.')],
    });
    const quick = server.handlers['files.resolve']!;
    let release = (): void => {};
    server.handlers['files.resolve'] = (params: unknown) =>
      (params as { path: string }).path === 'components/Button.tsx'
        ? new Promise((done) => (release = () => done(quick(params))))
        : quick(params);
    await user.click(await screen.findByRole('link', { name: 'components/Button.tsx' }));
    await waitFor(() => expect(server.calls('files.resolve')).toHaveLength(1));
    await user.click(screen.getByRole('link', { name: 'components/PaymentDetailsDialog.tsx' }));
    await waitFor(() =>
      expect(editors.at(-1)?.options.path).toBe('libs/pay/components/PaymentDetailsDialog.tsx'),
    );
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(picker()).toBeNull();
    expect(editors.at(-1)?.options.path).toBe('libs/pay/components/PaymentDetailsDialog.tsx');
  });

  it('an answer that comes after the chat changed is dropped', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, view } = await renderChat({
      capabilities: RESOLVES,
      project: MONOREPO,
      items: [text('t1', 'See `components/Button.tsx`.')],
    });
    const quick = server.handlers['files.resolve']!;
    let release = (): void => {};
    server.handlers['files.resolve'] = (params: unknown) =>
      new Promise((done) => (release = () => done(quick(params))));
    await user.click(await screen.findByRole('link', { name: 'components/Button.tsx' }));
    await waitFor(() => expect(server.calls('files.resolve')).toHaveLength(1));
    server.handlers['chat.open'] = () => ({
      summary: summary('s2', { status: 'idle', live: true }),
      header: {},
      items: [],
      hasMore: false,
      seq: 1,
      tasks: [],
    });
    await view.rerender({ ref: { machineId: LOCAL, sessionId: 's2' } });
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(picker()).toBeNull();
  });
});

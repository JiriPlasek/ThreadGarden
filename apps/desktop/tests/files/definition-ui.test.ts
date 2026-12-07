/** Go to definition in a chat's file tab: F12, the picker, the notes, back and forward. */
import {
  FILES_CAPABILITY,
  FILES_DEFINITION_CAPABILITY,
  type FileDefinitionResult,
} from '@threadgarden/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import { LOCAL } from '../layout/harness';
import { SID, openFile, openPanel, renderChat, typeInto } from './chat-harness';
import { editors, resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

const DEFINES = ['remote', FILES_CAPABILITY, FILES_DEFINITION_CAPABILITY];

/** The chat with src/a.ts open and the cursor on its `a` (line 1, column 14). */
const withA = async (answer: (params: unknown) => unknown, capabilities = DEFINES) => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const env = await renderChat({ capabilities });
  env.server.handlers['files.definition'] = answer;
  await openPanel(user);
  const editor = await openFile(user, 'src/a.ts');
  editor.textarea.setSelectionRange(13, 13);
  return { ...env, user, editor };
};

const f12 = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'F12', code: 'F12' });
const result = (r: FileDefinitionResult) => () => r;
const B = { path: 'src/b.ts', line: 1, column: 1, preview: 'b' };

describe('go to definition', () => {
  it('one target: its file opens with the cursor at the line and column', async () => {
    const { editor, server, workspace } = await withA(result({ targets: [B], via: 'typescript' }));
    await f12(editor.textarea);
    await waitFor(() => expect(workspace.active).toBe('file:src/b.ts'));
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('src/b.ts'));
    await waitFor(() => expect(editors.at(-1)?.revealedAt).toEqual([{ line: 1, column: 1 }]));
    const asked = server.calls('files.definition').at(-1)!.params as Record<string, unknown>;
    expect(asked).toMatchObject({ path: 'src/a.ts', line: 1, column: 14 });
    // Saved: nothing more to send than the position.
    expect(asked).not.toHaveProperty('content');
  });

  it('sends the unsaved text when the file has edits', async () => {
    const { editor, server } = await withA(result({ targets: [B], via: 'search' }));
    typeInto(editor.textarea, 'export const a = 2;\n');
    editor.textarea.setSelectionRange(13, 13);
    await f12(editor.textarea);
    await waitFor(() => expect(server.calls('files.definition')).toHaveLength(1));
    expect(server.calls('files.definition')[0]!.params).toMatchObject({
      content: 'export const a = 2;\n',
    });
  });

  it('several targets: a picker with each line, and the one picked opens', async () => {
    const other = { path: 'README.md', line: 1, column: 3, preview: '# Hello' };
    const { editor, user, workspace } = await withA(result({ targets: [B, other], via: 'search' }));
    await f12(editor.textarea);
    const picker = await screen.findByRole('dialog', { name: 'Definitions of a' });
    const options = within(picker).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('b.ts:1'),
      expect.stringContaining('README.md:1'),
    ]);
    expect(options[1]!.textContent).toContain('# Hello');
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expect(workspace.active).toBe('file:README.md'));
    await waitFor(() => expect(editors.at(-1)?.revealedAt).toEqual([{ line: 1, column: 3 }]));
  });

  it('none: says so, by the name', async () => {
    const { editor } = await withA(result({ targets: [], via: 'search' }));
    await f12(editor.textarea);
    expect(await screen.findByText('No definition found for a.')).toBeTruthy();
  });

  it("only outside the chat's folder: says where", async () => {
    const { editor } = await withA(
      result({ targets: [], via: 'typescript', outside: '@types/node' }),
    );
    await f12(editor.textarea);
    expect(
      await screen.findByText("a is defined outside this chat's folder (@types/node)."),
    ).toBeTruthy();
  });

  it('says "Finding definition…" while it takes a while', async () => {
    let answer: (r: FileDefinitionResult) => void = () => {};
    const { editor, workspace } = await withA(
      () => new Promise<FileDefinitionResult>((r) => (answer = r)),
    );
    await f12(editor.textarea);
    expect(screen.queryByText('Finding definition…')).toBeNull();
    expect(await screen.findByText('Finding definition…')).toBeTruthy();
    answer({ targets: [B], via: 'typescript' });
    await waitFor(() => expect(workspace.active).toBe('file:src/b.ts'));
    await waitFor(() => expect(screen.queryByText('Finding definition…')).toBeNull());
  });

  it('Alt+← goes back to where it was, Alt+→ forward again', async () => {
    const { editor, workspace } = await withA(result({ targets: [B], via: 'typescript' }));
    await f12(editor.textarea);
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('src/b.ts'));
    const b = editors.at(-1)!;
    await fireEvent.keyDown(b.textarea, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true });
    await waitFor(() => expect(workspace.active).toBe('file:src/a.ts'));
    const a = editors.findLast((e) => e.options.path === 'src/a.ts' && !e.destroyed)!;
    await waitFor(() => expect(a.revealedAt.at(-1)).toEqual({ line: 1, column: 14 }));
    await fireEvent.keyDown(a.textarea, { key: 'ArrowRight', code: 'ArrowRight', altKey: true });
    await waitFor(() => expect(workspace.active).toBe('file:src/b.ts'));
  });

  it('the way back survives the chat view being shown again (a chat-tab switch)', async () => {
    const { editor, view, context, workspace } = await withA(
      result({ targets: [B], via: 'typescript' }),
    );
    await f12(editor.textarea);
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('src/b.ts'));
    // Away to another chat and back: the view is made again.
    view.unmount();
    render(ChatView, { props: { ref: { machineId: LOCAL, sessionId: SID } }, context });
    await waitFor(() =>
      expect(editors.findLast((e) => e.options.path === 'src/b.ts' && !e.destroyed)).toBeTruthy(),
    );
    const b = editors.findLast((e) => e.options.path === 'src/b.ts' && !e.destroyed)!;
    await fireEvent.keyDown(b.textarea, { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true });
    await waitFor(() => expect(workspace.active).toBe('file:src/a.ts'));
  });

  it('AltGr+← (Ctrl and Alt) is not back', async () => {
    const { editor, workspace } = await withA(result({ targets: [B], via: 'typescript' }));
    await f12(editor.textarea);
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('src/b.ts'));
    const b = editors.at(-1)!;
    await fireEvent.keyDown(b.textarea, {
      key: 'ArrowLeft',
      code: 'ArrowLeft',
      altKey: true,
      ctrlKey: true,
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(workspace.active).toBe('file:src/b.ts');
  });

  it('a machine without it says to update, and is never asked', async () => {
    const { editor, server } = await withA(result({ targets: [B], via: 'search' }), [
      'remote',
      FILES_CAPABILITY,
    ]);
    await f12(editor.textarea);
    expect(
      await screen.findByText('Update Threadgarden on This PC to go to definitions.'),
    ).toBeTruthy();
    expect(server.calls('files.definition')).toEqual([]);
  });

  it("a slow answer never lands over a later ask's", async () => {
    let calls = 0;
    let release = (): void => {};
    const other = { path: 'README.md', line: 1, column: 3, preview: '# Hello' };
    const { editor, workspace } = await withA(() =>
      ++calls === 1
        ? new Promise((done) => (release = () => done({ targets: [B, other], via: 'search' })))
        : { targets: [B], via: 'typescript' },
    );
    await f12(editor.textarea);
    await waitFor(() => expect(calls).toBe(1));
    await f12(editor.textarea);
    await waitFor(() => expect(workspace.active).toBe('file:src/b.ts'));
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('dialog', { name: 'Definitions of a' })).toBeNull();
  });
});

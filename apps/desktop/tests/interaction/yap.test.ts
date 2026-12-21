import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { TEAM_CREATE_CAPABILITY } from '@threadgarden/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dictation } from '../../src/lib/native';
import * as capture from '../../src/lib/components/composer/yap-recording';
import YapHost from '../../src/lib/components/composer/YapHost.svelte';
import NewChatDialog from '../../src/lib/components/NewChatDialog.svelte';
import { advertise, LOCAL, M1, project, setup, setupTwoMachines } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';
import { fill, renderChat, SID, CWD } from './helpers';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const configure = (s: FakeServer) => {
  advertise(s, 'yap');
  s.handlers['chat.models'] = () => [
    { value: 'sonnet', displayName: 'Sonnet' },
    { value: 'opus', displayName: 'Opus' },
    { value: 'codex:test', displayName: 'Codex · Test' },
  ];
  s.handlers['chat.yap'] = () => ({ text: 'Formatted text' });
};
const openYapChat = async () => {
  const env = await renderChat({ configure });
  render(YapHost, { context: env.context });
  return env;
};

let chunk: (data: Uint8Array) => void;

beforeEach(() => {
  dictation.available = true;
  vi.spyOn(dictation, 'check').mockResolvedValue({ state: 'ready' });
  vi.spyOn(dictation, 'transcribe').mockResolvedValue('last words');
  vi.spyOn(capture, 'recordYap').mockImplementation(
    (signal, _id, ready, emit) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        chunk = emit;
        let stopped = false;
        ready(() => {
          if (stopped) return;
          stopped = true;
          emit(new Uint8Array([2]));
          resolve();
        });
      }),
  );
});
afterEach(() => {
  sessionStorage.clear();
  dictation.available = false;
  vi.restoreAllMocks();
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
});

it('drains ordered segments, makes notes on the selected model and appends to a draft', async () => {
  const { server, composer } = await openYapChat();
  await fill(composer(), 'Existing');
  const first = Promise.withResolvers<string>();
  vi.mocked(dictation.transcribe).mockReturnValueOnce(first.promise);
  await click('Yap mode');
  const picker = await screen.findByRole('combobox', { name: 'Formatting model' });
  await within(picker).findByRole('option', { name: 'Opus' });
  await fireEvent.change(picker, { target: { value: 'opus' } });
  chunk(new Uint8Array([1]));
  await click('Stop and make notes');
  expect(dictation.transcribe).toHaveBeenCalledTimes(1);
  expect(server.calls('chat.yap')).toHaveLength(0);
  first.resolve('first words');
  await screen.findByText('Formatted text');
  expect(server.calls('chat.yap')[0]?.params).toEqual({
    sessionId: SID,
    cwd: CWD,
    model: 'opus',
    format: 'notes',
    transcript: 'first words\nlast words',
  });
  await click('Insert into draft');
  await waitFor(() => expect(composer().textContent).toBe('Existing Formatted text'));
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('previews prompts by default, then sends the edited prompt to the existing chat', async () => {
  const { server } = await openYapChat();
  await click('Yap mode');
  await click('Prompt');
  await click('Stop and create prompt');
  const output = await screen.findByDisplayValue('Formatted text');
  expect(server.calls('chat.send')).toHaveLength(0);
  await fireEvent.input(output, { target: { value: 'My revision' } });
  await click('Send prompt');
  await waitFor(() =>
    expect(server.calls('chat.send')[0]?.params).toMatchObject({
      sessionId: SID,
      text: 'My revision',
    }),
  );
});

it('starts a new Codex conversation only after explicit instant send', async () => {
  const { app, server, context } = await setup((s) => {
    configure(s);
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.commands'] = () => [];
    s.handlers['chat.create'] = () => ({ sessionId: 'picked' });
  });
  await app.places.refresh();
  app.interaction.openNewChat(CWD, LOCAL, 'codex');
  render(NewChatDialog, { context });
  render(YapHost, { context });
  await screen.findByRole('option', { name: 'Test' });
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  expect(server.calls('chat.create')).toHaveLength(0);
  await click('Stop and send');
  await waitFor(() =>
    expect(server.calls('chat.create')[0]?.params).toMatchObject({
      model: 'codex:test',
      text: 'Formatted text',
    }),
  );
  expect(server.calls('chat.yap')[0]?.params).toEqual({
    cwd: CWD,
    model: 'codex:test',
    format: 'prompt',
    transcript: 'last words',
  });
});

it('formats with the team lead instead of a previously selected solo runtime', async () => {
  const { app, server, context } = await setup((s) => {
    configure(s);
    advertise(s, TEAM_CREATE_CAPABILITY);
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.commands'] = () => [];
  });
  app.settings.agentTeam = true;
  await app.places.refresh();
  app.interaction.openNewChat(CWD, LOCAL, 'codex');
  render(NewChatDialog, { context });
  render(YapHost, { context });
  await fireEvent.click(await screen.findByRole('radio', { name: 'Claude + Codex' }));
  await fireEvent.change(await screen.findByRole('combobox', { name: 'Starts' }), {
    target: { value: 'claude' },
  });
  await click('Yap mode');
  await click('Stop and make notes');
  await screen.findByText('Formatted text');
  expect(server.calls('chat.yap')[0]?.params).toMatchObject({ model: 'sonnet' });
});

it('never runs a generated local command and keeps the text available', async () => {
  const { server } = await openYapChat();
  server.handlers['chat.yap'] = () => ({ text: '! example' });
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  await click('Stop and send');
  await screen.findByDisplayValue('! example');
  await screen.findByText(/Review the prompt/);
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('preserves a failed transcript across close, retrying without recording or auto-send', async () => {
  const { server } = await openYapChat();
  server.handlers['chat.yap'] = () => {
    throw new RpcFail('YAP_FAILED', 'Try later');
  };
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  await click('Stop and send');
  await screen.findByText(/Try later/);
  await click('Close');
  server.handlers['chat.yap'] = () => ({ text: 'Recovered' });
  await click('Yap mode');
  await screen.findByDisplayValue('last words');
  await click('Create prompt');
  await screen.findByDisplayValue('Recovered');
  expect(capture.recordYap).toHaveBeenCalledTimes(1);
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('keeps unsaved text in memory and ignores an abandoned formatting request', async () => {
  const { server } = await openYapChat();
  const response = Promise.withResolvers<{ text: string }>();
  server.handlers['chat.yap'] = () => response.promise;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  await click('Stop and send');
  await click('Stop waiting and keep transcript');
  await screen.findByDisplayValue('last words');
  await screen.findByText(/Could not save a recovery copy/);
  await click('Close');
  const bar = await screen.findByRole('button', { name: /Restore Yap mode.*Review transcript/ });
  response.resolve({ text: 'Old answer' });
  await fireEvent.click(bar);
  await screen.findByDisplayValue('last words');
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(capture.recordYap).toHaveBeenCalledOnce();
  await click('Discard');
  await click('Discard transcript and output');
  expect(screen.queryByRole('button', { name: /Restore Yap mode/ })).toBeNull();
});

it.each(['New project', 'Clone'])(
  'keeps %s setup in the visible form before sending',
  async (tab) => {
    const { app, server, context } = await setup((s) => {
      configure(s);
      s.handlers['projects.list'] = () => [project('p1', 'alpha')];
      s.handlers['chat.commands'] = () => [];
      s.handlers['projects.createIn'] = () => ({ path: '/work' });
      s.handlers['github.status'] = () => ({ ready: false, login: null, problem: 'Offline' });
    });
    await app.places.refresh();
    app.interaction.openNewChat(CWD, LOCAL, 'claude');
    render(NewChatDialog, { context });
    render(YapHost, { context });
    await fireEvent.click(await screen.findByRole('tab', { name: tab }));
    await screen.findByDisplayValue('/work');
    await click('Yap mode');
    await click('Prompt');
    await screen.findByText(/review the project settings/);
    expect(screen.queryByLabelText(/Send without review/)).toBeNull();
    await click('Stop and create prompt');
    await screen.findByDisplayValue('Formatted text');
    expect(screen.queryByRole('button', { name: 'Send prompt' })).toBeNull();
    await click('Insert into draft');
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'First message' }).textContent).toBe(
        'Formatted text',
      ),
    );
    expect(server.calls('chat.create')).toHaveLength(0);
  },
);

it('stops locally if hidden and never sends the transcript for formatting', async () => {
  const { server } = await openYapChat();
  await click('Yap mode');
  await screen.findByRole('button', { name: 'Stop only' });
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  await fireEvent(document, new Event('visibilitychange'));
  await screen.findByDisplayValue('last words');
  expect(server.calls('chat.yap')).toHaveLength(0);
});

it('keeps partial text local if transcription fails during instant send', async () => {
  const { server } = await openYapChat();
  vi.mocked(dictation.transcribe)
    .mockResolvedValueOnce('kept')
    .mockRejectedValueOnce('interrupted');
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  chunk(new Uint8Array([1]));
  await click('Stop and send');
  await screen.findByDisplayValue('kept');
  await screen.findByText(/could not be transcribed/);
  expect(server.calls('chat.yap')).toHaveLength(0);
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('keeps notes and prompts distinct for the same recording', async () => {
  const { server } = await openYapChat();
  await click('Yap mode');
  await click('Stop and make notes');
  await screen.findByText('Formatted text');
  await click('Prompt');
  await screen.findByDisplayValue('last words');
  server.handlers['chat.yap'] = () => ({ text: 'Second output' });
  await click('Create prompt');
  await screen.findByDisplayValue('Second output');
  await click('Notes');
  await screen.findByText('Formatted text');
  expect(capture.recordYap).toHaveBeenCalledTimes(1);
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('does not open a mic until the user accepts the speech model download', async () => {
  await openYapChat();
  vi.mocked(dictation.check).mockResolvedValueOnce({ state: 'needs-model', bytes: 59_707_625 });
  vi.spyOn(dictation, 'downloadModel').mockResolvedValue();
  await click('Yap mode');
  await screen.findByText(/Yap mode needs a speech model/);
  expect(capture.recordYap).not.toHaveBeenCalled();
  await click('Download and record');
  await click('Stop only');
  await screen.findByDisplayValue('last words');
  expect(dictation.downloadModel).toHaveBeenCalledTimes(1);
});

it('keeps the original folder through a pane unmount and never auto-sends after minimizing', async () => {
  const { app, view, server } = await openYapChat();
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  await click('Minimize Yap mode');
  const bar = await screen.findByRole('button', { name: /Restore Yap mode.*Recording.*alpha/ });
  expect(screen.queryByRole('dialog', { name: 'Yap mode' })).toBeNull();
  view.unmount();
  app.tabs.openTab('elsewhere');
  chunk(new Uint8Array([1]));
  await fireEvent.click(bar);
  await click('Stop and create prompt');
  await screen.findByDisplayValue('Formatted text');
  expect(app.tabs.active).toBe(app.tabs.keyOf(SID));
  expect(server.calls('chat.yap')[0]?.params).toMatchObject({
    cwd: CWD,
    sessionId: SID,
    transcript: 'last words\nlast words',
  });
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(capture.recordYap).toHaveBeenCalledOnce();
});

it('minimizes the New chat surface as well and preserves its first draft', async () => {
  const { app, server, context } = await setup((s) => {
    configure(s);
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.commands'] = () => [];
  });
  await app.places.refresh();
  app.interaction.openNewChat(CWD, LOCAL, 'codex');
  render(NewChatDialog, { context });
  render(YapHost, { context });
  await screen.findByRole('option', { name: 'Test' });
  await fill(
    (await screen.findByRole('textbox', { name: 'First message' })) as HTMLDivElement,
    'Already here',
  );
  await click('Yap mode');
  await click('Minimize Yap mode');
  await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await click('Stop recording');
  await screen.findByDisplayValue('last words');
  await click('Insert into draft');
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'First message' }).textContent).toBe(
      'Already here last words',
    ),
  );
  expect(server.calls('chat.create')).toHaveLength(0);
});

it('cancels automatic sending if minimized while the model is writing the prompt', async () => {
  const { server } = await openYapChat();
  const response = Promise.withResolvers<{ text: string }>();
  server.handlers['chat.yap'] = () => response.promise;
  await click('Yap mode');
  await click('Prompt');
  await fireEvent.click(await screen.findByLabelText(/Send without review/));
  await click('Stop and send');
  await screen.findByText('Writing prompt…');
  await click('Minimize Yap mode');
  response.resolve({ text: 'Ready to review' });
  await fireEvent.click(
    await screen.findByRole('button', { name: /Restore Yap mode.*Prompt ready/ }),
  );
  await screen.findByDisplayValue('Ready to review');
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('shows transcription progress, model work and completion even when minimized', async () => {
  const { server } = await openYapChat();
  const audio = Promise.withResolvers<string>();
  const output = Promise.withResolvers<{ text: string }>();
  vi.mocked(dictation.transcribe).mockReturnValueOnce(audio.promise);
  server.handlers['chat.yap'] = () => output.promise;
  await click('Yap mode');
  await click('Stop and make notes');
  await screen.findByText('Finishing transcript…');
  await screen.findByText(/0 of 1 section transcribed/);
  audio.resolve('Hello');
  await screen.findByText('Writing notes…');
  await click('Minimize Yap mode');
  await screen.findByRole('button', { name: /Restore Yap mode.*Writing notes/ });
  output.resolve({ text: '# Ready' });
  await fireEvent.click(
    await screen.findByRole('button', { name: /Restore Yap mode.*Notes ready/ }),
  );
  await screen.findByRole('heading', { name: 'Ready' });
});

it('renders sanitized notes and saves edited Markdown to the original folder on request', async () => {
  const { server } = await openYapChat();
  server.handlers['chat.yap'] = () => ({
    text: '# Overview\n\n- Item\n\n<script>alert(1)</script>',
  });
  server.handlers['chat.yapSave'] = () => ({ path: 'yap-demo.md' });
  await click('Yap mode');
  await click('Stop and make notes');
  const preview = await screen.findByRole('region', { name: 'Markdown preview' });
  expect(within(preview).getByRole('heading').textContent).toBe('Overview');
  expect(preview.querySelector('script')).toBeNull();
  expect(server.calls('chat.yapSave')).toHaveLength(0);
  await click('Edit Markdown');
  const content = '# Edited\n\n## Next\n\n- Test';
  await fireEvent.input(screen.getByRole('textbox', { name: 'Output' }), {
    target: { value: content },
  });
  await click('Preview');
  await screen.findByRole('heading', { name: 'Next' });
  await click('Save .md');
  await screen.findByText(/Saved yap-demo.md/);
  expect(server.calls('chat.yapSave')[0]?.params).toEqual({ cwd: CWD, sessionId: SID, content });
  expect(server.calls('chat.send')).toHaveLength(0);
});

it('explains why an older paired machine cannot format a recording', async () => {
  const { app, context } = await setupTwoMachines({
    configureRemote: (s) => {
      s.handlers['projects.list'] = () => [project('p1', 'alpha')];
      s.handlers['chat.models'] = () => [];
      s.handlers['chat.commands'] = () => [];
    },
  });
  await app.places.refresh();
  app.interaction.openNewChat(CWD, M1, 'claude');
  render(NewChatDialog, { context });
  render(YapHost, { context });
  const button = await screen.findByRole('button', {
    name: /Update Threadgarden on .* to use Yap mode/,
  });
  expect(button.getAttribute('aria-disabled')).toBe('true');
  await fireEvent.click(button);
  expect(capture.recordYap).not.toHaveBeenCalled();
});

it('hides Yap for services without the capability', async () => {
  await renderChat();
  expect(screen.queryByRole('button', { name: 'Yap mode' })).toBeNull();
});

const openNewProjectForm = async () => {
  const env = await setup((s) => {
    configure(s);
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.commands'] = () => [];
    s.handlers['projects.createIn'] = () => ({ path: '/work' });
    s.handlers['github.status'] = () => ({ ready: false, login: null, problem: 'Offline' });
  });
  await env.app.places.refresh();
  env.app.interaction.openNewChat(CWD, LOCAL, 'claude');
  render(NewChatDialog, { context: env.context });
  render(YapHost, { context: env.context });
  await fireEvent.click(await screen.findByRole('tab', { name: 'New project' }));
  await screen.findByDisplayValue('/work');
  return env;
};
const dialogs = () => document.querySelectorAll('[role="dialog"]');

it('restores Yap instead of replacing the New chat form it holds when New chat is opened again', async () => {
  const { app } = await openNewProjectForm();
  await click('Yap mode');
  await click('Minimize Yap mode');
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  // Ctrl+N, the tab bar's "+" or any other caller.
  app.interaction.openNewChat(null, null);
  await screen.findByRole('button', { name: 'Minimize Yap mode' });
  expect(screen.queryByRole('button', { name: /Restore Yap mode/ })).toBeNull();
  expect(dialogs()).toHaveLength(1);
  await click('Stop and make notes');
  await click('Insert into draft');
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'First message' }).textContent).toBe(
      'Formatted text',
    ),
  );
  expect(dialogs()).toHaveLength(1);
  expect(screen.getByRole('tab', { name: 'New project' }).getAttribute('aria-selected')).toBe(
    'true',
  );
  expect(screen.getByDisplayValue('/work')).toBeTruthy();
});

it('keeps an open New chat form when New chat is opened again', async () => {
  const { app } = await openNewProjectForm();
  app.interaction.openNewChat(null, null);
  await tick();
  expect(screen.getByRole('tab', { name: 'New project' }).getAttribute('aria-selected')).toBe(
    'true',
  );
  expect(screen.getByDisplayValue('/work')).toBeTruthy();
  expect(dialogs()).toHaveLength(1);
});

import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { it, expect } from 'vitest';
import CodexAccountPanel from '../../src/lib/components/CodexAccountPanel.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { LOCAL, setupTwoMachines, setup } from '../layout/harness';

it('manages a paired account in Settings and cancels the device flow on leaving', async () => {
  const attempt = crypto.randomUUID();
  const env = await setupTwoMachines({
    m1Capabilities: ['remote', 'codex-login'],
    configureRemote: (s) => {
      s.handlers['codex.account'] = () => ({
        account: { kind: 'login', email: 'account@example.test', runtime: 'codex' },
        signingIn: false,
      });
      s.handlers['codex.signIn'] = () => ({
        attempt,
        url: 'https://auth.openai.com/codex/device',
        code: 'ABCD-1234',
      });
      s.handlers['codex.signInCancel'] = () => ({});
    },
  });
  render(SettingsDialog, { context: env.context });
  env.app.interaction.settingsOpen = true;
  await userEvent.click(await screen.findByRole('tab', { name: 'Accounts' }));
  expect(await screen.findByText('account@example.test')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(screen.queryByText('Use API key')).toBeNull();
  expect(screen.queryByText('Sign in with ChatGPT')).toBeNull();
  await userEvent.click(screen.getByText('Use device code'));
  expect(await screen.findByText('ABCD-1234')).toBeTruthy();
  expect(env.remote.calls('codex.signIn')[0]?.params).toEqual({ method: 'device' });
  await userEvent.click(screen.getByRole('tab', { name: 'General' }));
  await waitFor(() =>
    expect(env.remote.calls('codex.signInCancel')[0]?.params).toEqual({ attempt }),
  );
});

it('rejects non-HTTPS links with a misleading origin and cancels the malformed challenge', async () => {
  const attempt = crypto.randomUUID();
  const env = await setup((s) => {
    s.handlers['codex.account'] = () => ({ account: null, signingIn: false });
    s.handlers['codex.signIn'] = () => ({ attempt, url: 'blob:https://auth.openai.com/test' });
    s.handlers['codex.signInCancel'] = () => ({});
  });
  render(CodexAccountPanel, {
    context: env.context,
    props: { machine: env.app.machines.get(LOCAL)!, action: 'login' },
  });
  await userEvent.click(await screen.findByText('Sign in with ChatGPT'));
  expect(await screen.findByText('Codex returned an invalid sign-in link.')).toBeTruthy();
  expect(screen.queryByText('Open OpenAI')).toBeNull();
  await waitFor(() =>
    expect(env.server.calls('codex.signInCancel')[0]?.params).toEqual({ attempt }),
  );
});

it('uses a masked local key field, sends the key once and refreshes the account', async () => {
  let signedIn = false;
  const env = await setup((s) => {
    s.handlers['codex.account'] = () => ({
      account: signedIn ? { kind: 'apiKey' } : null,
      signingIn: false,
    });
    s.handlers['codex.signInKey'] = () => {
      signedIn = true;
      return {};
    };
  });
  render(CodexAccountPanel, {
    context: env.context,
    props: { machine: env.app.machines.get(LOCAL)!, action: 'login' },
  });
  await userEvent.click(await screen.findByText('Use API key'));
  const input = screen.getByLabelText('OpenAI API key') as HTMLInputElement;
  expect(input.type).toBe('password');
  await userEvent.type(input, 'test-credential');
  await userEvent.click(screen.getByText('Save key'));
  expect(await screen.findByText('Signed in.')).toBeTruthy();
  expect(env.server.calls('codex.signInKey').map((c) => c.params)).toEqual([
    { apiKey: 'test-credential' },
  ]);
  expect(screen.queryByDisplayValue('test-credential')).toBeNull();
});

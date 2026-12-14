import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { RpcFail } from '../service/fake-ws';
import { it, expect, vi } from 'vitest';
import CodexAccountPanel from '../../src/lib/components/CodexAccountPanel.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { LOCAL, M1, setupTwoMachines, setup } from '../layout/harness';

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

it('keeps the paired device challenge across disconnect and timeout, then checks the same attempt', async () => {
  const attempt = crypto.randomUUID();
  let calls = 0;
  const env = await setupTwoMachines({
    m1Capabilities: ['remote', 'codex-login'],
    configureRemote: (s) => {
      s.handlers['codex.account'] = () => ({
        account: calls > 2 ? { kind: 'login', email: 'signed@example.test' } : null,
        signingIn: false,
      });
      s.handlers['codex.signIn'] = () => ({
        attempt,
        url: 'https://auth.openai.com/codex/device',
        code: 'ABCD-1234',
      });
      s.handlers['codex.signInStatus'] = () => {
        calls++;
        if (calls === 1) throw new RpcFail('DISCONNECTED');
        if (calls === 2) throw new RpcFail('TIMEOUT');
        return { status: 'success' };
      };
      s.handlers['codex.signInCancel'] = () => ({});
    },
  });
  render(SettingsDialog, { context: env.context });
  env.app.interaction.settingsOpen = true;
  await userEvent.click(await screen.findByRole('tab', { name: 'Accounts' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  const device = screen.getByText('Use device code');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await fireEvent.click(device);
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toBe(1);
    const machine = env.app.machines.get(M1)!;
    machine.status = 'unreachable';
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toBe(1);
    expect(screen.getByText('ABCD-1234')).toBeTruthy();
    machine.status = 'on';
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(screen.getByText('ABCD-1234')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(6000);
    expect(screen.getByText('Signed in.')).toBeTruthy();
    expect(env.remote.calls('codex.signInStatus').map((c) => c.params)).toEqual([
      { attempt },
      { attempt },
      { attempt },
    ]);
    expect(env.remote.calls('codex.signInCancel')).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { before: null, after: 'new@example.test', success: true },
  { before: null, after: null, success: false },
  { before: 'old@example.test', after: 'old@example.test', success: false },
])('rechecks a forgotten outcome from $before to $after', async ({ before, after, success }) => {
  let email = before;
  const env = await setup((s) => {
    s.handlers['codex.account'] = () => ({
      account: email ? { runtime: 'codex', kind: 'login', email } : null,
      signingIn: false,
    });
    s.handlers['codex.signIn'] = () => ({
      attempt: crypto.randomUUID(),
      url: 'https://auth.openai.com/codex/device',
      code: 'ABCD-1234',
    });
    s.handlers['codex.signInStatus'] = () => {
      email = after;
      return { status: 'failed' };
    };
  });
  render(CodexAccountPanel, {
    context: env.context,
    props: { machine: env.app.machines.get(LOCAL)!, action: 'login' },
  });
  const button = await screen.findByText('Use device code');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await fireEvent.click(button);
    await vi.advanceTimersByTimeAsync(1500);
    expect(screen.queryByText('ABCD-1234')).toBeNull();
    expect(screen.getByText(after ?? 'Signed out')).toBeTruthy();
    expect(
      screen.getByText(success ? 'Signed in.' : 'Sign-in failed or expired. Start again.'),
    ).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('expires an online device code with its own message when the account read fails', async () => {
  let reads = 0;
  const env = await setup((s) => {
    s.handlers['codex.account'] = () => {
      if (reads++ > 0) throw new RpcFail('TIMEOUT');
      return { account: null, signingIn: false };
    };
    s.handlers['codex.signIn'] = () => ({
      attempt: crypto.randomUUID(),
      url: 'https://auth.openai.com/codex/device',
      code: 'ABCD-1234',
    });
    s.handlers['codex.signInStatus'] = () => ({ status: 'pending' });
  });
  render(CodexAccountPanel, {
    context: env.context,
    props: { machine: env.app.machines.get(LOCAL)!, action: 'login' },
  });
  const button = await screen.findByText('Use device code');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await fireEvent.click(button);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(screen.queryByText('ABCD-1234')).toBeNull();
    expect(reads).toBe(2);
    expect(screen.getByText('Sign-in expired. Start again.')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('retires an offline device code at 15 minutes and stops retrying', async () => {
  const env = await setupTwoMachines({
    m1Capabilities: ['remote', 'codex-login'],
    configureRemote: (s) => {
      s.handlers['codex.account'] = () => ({ account: null, signingIn: false });
      s.handlers['codex.signIn'] = () => ({
        attempt: crypto.randomUUID(),
        url: 'https://auth.openai.com/codex/device',
        code: 'ABCD-1234',
      });
      s.handlers['codex.signInStatus'] = () => {
        throw new RpcFail('DISCONNECTED');
      };
    },
  });
  const machine = env.app.machines.get(M1)!;
  render(CodexAccountPanel, { context: env.context, props: { machine, action: 'login' } });
  const button = await screen.findByText('Use device code');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await fireEvent.click(button);
    await vi.advanceTimersByTimeAsync(1500);
    machine.status = 'unreachable';
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1501);
    expect(screen.getByText('ABCD-1234')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1);
    expect(screen.queryByText('ABCD-1234')).toBeNull();
    expect(screen.getByText('Sign-in expired. Start again.')).toBeTruthy();
    const calls = env.remote.calls('codex.signInStatus').length;
    expect(calls).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(env.remote.calls('codex.signInStatus')).toHaveLength(calls);
  } finally {
    vi.useRealTimers();
  }
});

it('cancels the challenge on a non-transient poll failure', async () => {
  const attempt = crypto.randomUUID();
  const env = await setup((s) => {
    s.handlers['codex.account'] = () => ({ account: null, signingIn: false });
    s.handlers['codex.signIn'] = () => ({ attempt, url: 'https://auth.openai.com/authorize' });
    s.handlers['codex.signInStatus'] = () => {
      throw new RpcFail('LOGIN_FAILED');
    };
    s.handlers['codex.signInCancel'] = () => ({});
  });
  render(CodexAccountPanel, {
    context: env.context,
    props: { machine: env.app.machines.get(LOCAL)!, action: 'login' },
  });
  const browser = await screen.findByText('Sign in with ChatGPT');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await fireEvent.click(browser);
    await vi.advanceTimersByTimeAsync(1500);
    expect(screen.getByRole('alert').textContent).toContain('Could not check');
    expect(env.server.calls('codex.signInCancel')[0]?.params).toEqual({ attempt });
  } finally {
    vi.useRealTimers();
  }
});

it('only lets the local desktop cancel an abandoned sign-in and refreshes the account', async () => {
  let signingIn = true;
  const env = await setupTwoMachines({
    m1Capabilities: ['remote', 'codex-login'],
    configure: (s) => {
      s.handlers['codex.account'] = () => ({ account: null, signingIn });
      s.handlers['codex.signInCancel'] = () => {
        signingIn = false;
        return {};
      };
    },
    configureRemote: (s) => {
      s.handlers['codex.account'] = () => ({ account: null, signingIn: true });
    },
  });
  for (const id of [LOCAL, M1])
    render(CodexAccountPanel, {
      context: env.context,
      props: { machine: env.app.machines.get(id)! },
    });
  expect(await screen.findByText(/Another sign-in is in progress on Ubuntu PC/)).toBeTruthy();
  await userEvent.click(await screen.findByText('Cancel current sign-in'));
  expect(await screen.findByText('Sign in')).toBeTruthy();
  expect(env.server.calls('codex.signInCancel')[0]?.params).toEqual({});
  expect(env.remote.calls('codex.signInCancel')).toHaveLength(0);
  expect(screen.queryByText('Cancel current sign-in')).toBeNull();
});

it('does not ask to sign out again when the machine is signed out', async () => {
  const env = await setup((s) => {
    s.handlers['codex.account'] = () => ({ account: null, signingIn: false });
  });
  render(CodexAccountPanel, {
    context: env.context,
    props: { machine: env.app.machines.get(LOCAL)!, action: 'logout' },
  });
  expect(await screen.findByText('Signed out')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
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

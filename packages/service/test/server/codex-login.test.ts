import { it, expect, vi } from 'vitest';
import { CodexChallengeSchema } from '@threadgarden/protocol';
import { registerCodexLoginHandlers } from '../../src/server/handlers/codex-login.js';
import { Router } from '../../src/server/router.js';
import type { RpcMessage } from '../../src/sdk/codex-client.js';

const setup = (unsafe = false) => {
  const changed = vi.fn();
  const log = vi.fn();
  const router = new Router({ error: log });
  let exit: (error: Error) => void = () => {};
  let send: (message: RpcMessage) => void = () => {};
  const close = vi.fn();
  const request = vi.fn(
    async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (method === 'account/read')
        return {
          account: { type: 'chatgpt', email: 'me@example.test', planType: 'pro', token: 'secret' },
        };
      if (method === 'account/login/start') {
        if (params.type === 'apiKey') {
          if (unsafe) throw new Error('Rejected ' + String(params.apiKey));
          return { type: 'apiKey' };
        }
        return {
          type: params.type,
          loginId: 'id',
          authUrl: unsafe
            ? 'https://auth.openai.com.evil.example'
            : 'https://auth.openai.com/authorize',
          verificationUrl: 'https://auth.openai.com/codex/device',
          userCode: 'ABC-DEF',
        };
      }
      return {};
    },
  );
  const dispose = registerCodexLoginHandlers(router, {
    changed,
    env: () => ({}),
    connect: (_, onMessage, onExit) => {
      exit = onExit;
      send = onMessage;
      return { request, notify: () => {}, reply: () => {}, reject: () => {}, close };
    },
  });
  const call = (method: string, params: unknown = {}, origin: 'local' | 'remote' = 'local') =>
    router.dispatch({ id: 1, method: 'codex.' + method, params }, { clientId: 'client', origin });
  const start = async () => {
    const r = await call('signIn', { method: 'device' }, 'remote');
    return CodexChallengeSchema.parse('result' in r ? r.result : null);
  };
  return {
    changed,
    request,
    log,
    close,
    dispose,
    call,
    start,
    exit: () => exit(new Error('closed')),
    complete: (loginId: string) =>
      send({ method: 'account/login/completed', params: { loginId, success: true } }),
  };
};

it('limits account fields and refuses remote browser callbacks and key uploads', async () => {
  const { call, request } = setup();
  expect(await call('account', {}, 'remote')).toEqual({
    id: 1,
    result: {
      account: { runtime: 'codex', kind: 'login', email: 'me@example.test', plan: 'pro' },
      signingIn: false,
    },
  });
  expect(await call('signInKey', {}, 'remote')).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(await call('signIn', { method: 'browser' }, 'remote')).toMatchObject({
    error: { code: 'FORBIDDEN' },
  });
  expect(request).toHaveBeenCalledTimes(2);
});
it('keeps a single device flow alive and observes only its completion', async () => {
  const { call, start, complete, changed, close } = setup();
  const { attempt, code } = await start();
  expect(code).toBe('ABC-DEF');
  expect(await call('signOut')).toMatchObject({ error: { code: 'LOGIN_BUSY' } });
  complete('wrong');
  expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'pending' } });
  expect(close).not.toHaveBeenCalled();
  complete('id');
  complete('id');
  expect(changed).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'success' } });
});
it('cancels the matching attempt, ignores stale cancellation and disposes pending logins', async () => {
  const { call, start, dispose, close, request, changed } = setup();
  const { attempt } = await start();
  await call('signInCancel', { attempt });
  expect(request).toHaveBeenCalledWith('account/login/cancel', { loginId: 'id' });
  await start();
  await call('signInCancel', { attempt });
  expect(close).toHaveBeenCalledOnce();
  dispose();
  expect(close).toHaveBeenCalledTimes(2);
  expect(changed).not.toHaveBeenCalled();
});
it('expires an abandoned login, releases the client and permits a retry', async () => {
  vi.useFakeTimers();
  try {
    const { call, start, close, dispose } = setup();
    const { attempt } = await start();
    vi.advanceTimersByTime(15 * 60_000);
    expect(close).toHaveBeenCalledOnce();
    expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'failed' } });
    await start();
    dispose();
  } finally {
    vi.useRealTimers();
  }
});

it('allows only local clients to cancel without the attempt ID', async () => {
  const { start, call, close } = setup();
  const { attempt } = await start();
  expect(await call('signInCancel', {}, 'remote')).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(await call('signInCancel', { attemptId: attempt })).toMatchObject({
    error: { code: 'INVALID_PARAMS' },
  });
  expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'pending' } });
  expect(await call('signInCancel')).toMatchObject({ result: {} });
  expect(close).toHaveBeenCalledOnce();
  expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'failed' } });
  const next = await start();
  expect(await call('signInCancel', { attempt: next.attempt }, 'remote')).toMatchObject({
    result: {},
  });
  expect(close).toHaveBeenCalledTimes(2);
});

it('preserves a completed result across subsequent attempts until expiry', async () => {
  vi.useFakeTimers();
  try {
    const { start, call, complete } = setup();
    const { attempt } = await start();
    complete('id');
    await start();
    await call('signInCancel');
    expect(await call('signInStatus', { attempt })).toMatchObject({
      result: { status: 'success' },
    });
    vi.advanceTimersByTime(15 * 60_000 - 1);
    expect(await call('signInStatus', { attempt })).toMatchObject({
      result: { status: 'success' },
    });
    vi.advanceTimersByTime(1);
    expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'failed' } });
  } finally {
    vi.useRealTimers();
  }
});

it('applies an early completion after receiving the matching login ID', async () => {
  const { request, start, complete, call, changed } = setup();
  request.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
    complete('id');
    return {
      type: 'chatgptDeviceCode',
      loginId: 'id',
      verificationUrl: 'https://auth.openai.com/codex/device',
      userCode: 'ABC-DEF',
    };
  });
  const { attempt } = await start();
  expect(changed).toHaveBeenCalledOnce();
  expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'success' } });
});

it('allows a retry after the app-server exits mid-attempt', async () => {
  const { start, exit, call, changed, dispose } = setup();
  const { attempt } = await start();
  exit();
  expect(await call('signInStatus', { attempt })).toMatchObject({ result: { status: 'failed' } });
  expect((await start()).attempt).not.toBe(attempt);
  expect(changed).not.toHaveBeenCalled();
  dispose();
});

it('disposes a pending login/start and ignores the late challenge', async () => {
  const { request, call, dispose, close, changed, start } = setup();
  let resolve!: (result: Record<string, unknown>) => void;
  request.mockResolvedValueOnce({}).mockImplementationOnce(() => new Promise((r) => (resolve = r)));
  const result = call('signIn', { method: 'browser' });
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith('account/login/start', { type: 'chatgpt' }),
  );
  dispose();
  resolve({ type: 'chatgpt', loginId: 'id', authUrl: 'https://auth.openai.com/authorize' });
  expect(await result).toMatchObject({ error: { code: 'LOGIN_FAILED' } });
  expect(close).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
  await start();
  dispose();
});

it('keeps credentials out of failures, logs and redirects', async () => {
  const { call, log, close } = setup(true);
  const r = await call('signInKey', { apiKey: 'private-token' });
  expect(r).toMatchObject({ error: { code: 'LOGIN_FAILED' } });
  expect(JSON.stringify(r)).not.toContain('private-token');
  expect(await call('signIn', { method: 'browser' })).toMatchObject({
    error: { code: 'LOGIN_FAILED' },
  });
  expect(log).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(2);
});
it('passes local keys and logout to Codex and restarts only after success', async () => {
  const { call, request, changed } = setup();
  expect(await call('signInKey', { apiKey: ' test-key ' })).toMatchObject({ result: {} });
  expect(request).toHaveBeenCalledWith('account/login/start', {
    type: 'apiKey',
    apiKey: 'test-key',
  });
  expect(await call('signOut', {}, 'remote')).toMatchObject({ result: {} });
  expect(request).toHaveBeenCalledWith('account/logout', {});
  expect(changed).toHaveBeenCalledTimes(2);
});

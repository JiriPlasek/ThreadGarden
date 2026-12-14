import { randomUUID } from 'node:crypto';
import type { CodexAccount, CodexChallenge } from '@threadgarden/protocol';
import {
  CodexNotFoundError,
  connectCodex,
  initializeCodex,
  type CodexConnection,
  type ConnectCodex,
  type RpcMessage,
} from '../../sdk/codex-client.js';
import { rec, str } from '../../sdk/codex-events.js';
import { ServiceError, type Router } from '../router.js';

type LoginDeps = {
  env: () => NodeJS.ProcessEnv;
  changed: () => void;
  connect?: ConnectCodex;
};

type Attempt = {
  id: string;
  loginId: string;
  client: CodexConnection;
  timer: NodeJS.Timeout;
};

const safe = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if (error instanceof CodexNotFoundError)
      throw new ServiceError('CODEX_MISSING', 'Install the Codex CLI on this machine first.');
    throw new ServiceError(
      'LOGIN_FAILED',
      'Codex could not complete the request. Check the CLI version and sign-in settings on this machine.',
    );
  }
};

export const registerCodexLoginHandlers = (router: Router, deps: LoginDeps) => {
  let active: Attempt | undefined;
  let busy = false;
  let previous: { id: string; status: 'success' | 'failed' } | undefined;
  const connect = deps.connect ?? connectCodex;

  const finish = (attempt: Attempt, success: boolean): void => {
    if (active !== attempt) return;
    clearTimeout(attempt.timer);
    active = undefined;
    previous = { id: attempt.id, status: success ? 'success' : 'failed' };
    attempt.client.close();
    if (success) deps.changed();
  };

  const cancel = (attempt: Attempt): void => {
    if (attempt.loginId)
      void attempt.client
        .request('account/login/cancel', { loginId: attempt.loginId })
        .catch(() => {});
    finish(attempt, false);
  };
  const dispose = (): void => {
    if (active) cancel(active);
  };

  const exclusive = async <T>(run: () => Promise<T>): Promise<T> => {
    if (active || busy)
      throw new ServiceError(
        'LOGIN_BUSY',
        'A Codex account change is already in progress on this machine.',
      );
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  };

  const request = async (method: string, params: Record<string, unknown>) => {
    const client = connect(
      deps.env(),
      () => {},
      () => {},
    );
    try {
      await initializeCodex(client);
      return await client.request(method, params);
    } finally {
      client.close();
    }
  };

  router.register('codex.account', () =>
    safe(async (): Promise<CodexAccount> => {
      const response = await request('account/read', { refreshToken: false });
      const account = rec(response.account);
      return {
        account: !response.account
          ? null
          : account.type === 'chatgpt'
            ? {
                runtime: 'codex',
                kind: 'login',
                ...(str(account.email) ? { email: str(account.email) } : {}),
                ...(str(account.planType) ? { plan: str(account.planType) } : {}),
              }
            : { runtime: 'codex', kind: account.type === 'apiKey' ? 'apiKey' : 'provider' },
        signingIn: !!active || busy,
      };
    }),
  );

  router.register('codex.signIn', ({ method }, ctx) =>
    safe(() =>
      exclusive(async (): Promise<CodexChallenge> => {
        const browser = method === 'browser';
        if (browser && ctx.origin !== 'local')
          throw new ServiceError('FORBIDDEN', 'Use a device code to sign in on another machine.');
        const id = randomUUID();
        let early: RpcMessage | undefined;
        const complete = (message: RpcMessage) => {
          if (message.method !== 'account/login/completed' || active?.id !== id) return;
          if (!active.loginId) {
            early = message;
            return;
          }
          if (message.params?.loginId === active.loginId)
            finish(active, message.params.success === true);
        };
        const client = connect(deps.env(), complete, () => {
          if (active?.id === id) finish(active, false);
        });
        const timer = setTimeout(() => {
          if (active?.id === id) cancel(active);
        }, 15 * 60_000);
        timer.unref();
        const attempt = { id, client, timer, loginId: '' };
        active = attempt;
        try {
          await initializeCodex(client);
          const type = browser ? 'chatgpt' : 'chatgptDeviceCode';
          const challenge = await client.request('account/login/start', { type });
          attempt.loginId = str(challenge.loginId);
          const url = new URL(str(browser ? challenge.authUrl : challenge.verificationUrl));
          const code = str(challenge.userCode);
          if (
            active !== attempt ||
            challenge.type !== type ||
            !attempt.loginId ||
            (!browser && !code) ||
            url.origin !== 'https://auth.openai.com' ||
            url.username ||
            url.password
          )
            throw new Error();
          if (early) complete(early);
          return { attempt: id, url: url.href, ...(!browser ? { code } : {}) };
        } catch (error) {
          if (active === attempt) cancel(attempt);
          throw error;
        }
      }),
    ),
  );

  router.register('codex.signInStatus', async ({ attempt }) => ({
    status:
      active?.id === attempt ? 'pending' : previous?.id === attempt ? previous.status : 'failed',
  }));
  router.register('codex.signInCancel', async ({ attempt }) => {
    if (active?.id === attempt) cancel(active);
    return {};
  });

  router.register(
    'codex.signInKey',
    ({ apiKey }) =>
      safe(() =>
        exclusive(async () => {
          const result = await request('account/login/start', { type: 'apiKey', apiKey });
          if (result.type !== 'apiKey') throw new Error();
          deps.changed();
          return {};
        }),
      ),
    { localOnly: true },
  );

  router.register('codex.signOut', () =>
    safe(() =>
      exclusive(async () => {
        await request('account/logout', {});
        deps.changed();
        return {};
      }),
    ),
  );

  return dispose;
};

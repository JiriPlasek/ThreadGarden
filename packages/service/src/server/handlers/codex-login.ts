import { randomUUID } from 'node:crypto';
import {
  CODEX_LOGIN_ERRORS,
  CODEX_LOGIN_LIFETIME_MS,
  CodexChallengeSchema,
  type CodexAccount,
  type CodexChallenge,
} from '@threadgarden/protocol';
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
      throw new ServiceError(
        CODEX_LOGIN_ERRORS.missing,
        'Install the Codex CLI on this machine first.',
      );
    throw new ServiceError(
      CODEX_LOGIN_ERRORS.failed,
      'Codex could not complete the request. Check the CLI version and sign-in settings on this machine.',
    );
  }
};

export const registerCodexLoginHandlers = (router: Router, deps: LoginDeps) => {
  let active: Attempt | undefined;
  let busy = false;
  const outcomes = new Map<string, { status: 'success' | 'failed'; expires: number }>();
  const prune = () => {
    const now = Date.now();
    for (const [id, result] of outcomes) if (result.expires <= now) outcomes.delete(id);
  };
  const connect = deps.connect ?? connectCodex;

  const finish = (attempt: Attempt, success: boolean): void => {
    if (active !== attempt) return;
    clearTimeout(attempt.timer);
    active = undefined;
    prune();
    outcomes.set(attempt.id, {
      status: success ? 'success' : 'failed',
      expires: Date.now() + CODEX_LOGIN_LIFETIME_MS,
    });
    if (outcomes.size > 8) outcomes.delete(outcomes.keys().next().value!);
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
        CODEX_LOGIN_ERRORS.busy,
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
        signingIn: !!active,
      };
    }),
  );

  router.register('codex.signIn', ({ method }, ctx) =>
    safe(() =>
      exclusive(async (): Promise<CodexChallenge> => {
        const browser = method === 'browser';
        if (browser && ctx.origin !== 'local')
          throw new ServiceError(
            CODEX_LOGIN_ERRORS.forbidden,
            'Use a device code to sign in on another machine.',
          );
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
        }, CODEX_LOGIN_LIFETIME_MS);
        timer.unref();
        const attempt = { id, client, timer, loginId: '' };
        active = attempt;
        try {
          await initializeCodex(client);
          const type = browser ? 'chatgpt' : 'chatgptDeviceCode';
          const challenge = await client.request('account/login/start', { type });
          attempt.loginId = str(challenge.loginId);
          const code = str(challenge.userCode);
          if (
            active !== attempt ||
            challenge.type !== type ||
            !attempt.loginId ||
            (!browser && !code)
          )
            throw new Error();
          const result = CodexChallengeSchema.parse({
            attempt: id,
            url: browser ? challenge.authUrl : challenge.verificationUrl,
            ...(!browser ? { code } : {}),
          });
          if (early) complete(early);
          return result;
        } catch (error) {
          if (active === attempt) cancel(attempt);
          throw error;
        }
      }),
    ),
  );

  router.register('codex.signInStatus', async ({ attempt }) => {
    prune();
    return {
      status: active?.id === attempt ? 'pending' : (outcomes.get(attempt)?.status ?? 'failed'),
    };
  });
  router.register('codex.signInCancel', async ({ attempt }, ctx) => {
    if (attempt === undefined && ctx.origin !== 'local')
      throw new ServiceError(
        CODEX_LOGIN_ERRORS.forbidden,
        'Only the local desktop can cancel another sign-in.',
      );
    if (active && (attempt === undefined || active.id === attempt)) cancel(active);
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

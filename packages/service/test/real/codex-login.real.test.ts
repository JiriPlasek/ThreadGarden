import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexChallengeSchema } from '@threadgarden/protocol';
import { expect, it } from 'vitest';
import { registerCodexLoginHandlers } from '../../src/server/handlers/codex-login.js';
import { Router } from '../../src/server/router.js';

it('asks the installed CLI to store and remove a dummy key in an empty file-backed home', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tg-codex-login-'));
  const env = {
    ...process.env,
    CODEX_HOME: home,
    OPENAI_API_KEY: undefined,
    CODEX_API_KEY: undefined,
  };
  const router = new Router();
  const dispose = registerCodexLoginHandlers(router, { env: () => env, changed: () => {} });
  const call = (method: string, params: unknown = {}) =>
    router.dispatch(
      { id: 1, method: 'codex.' + method, params },
      { origin: 'local', clientId: 'local' },
    );
  try {
    await writeFile(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    expect(await call('account')).toMatchObject({ result: { account: null } });
    const start = await call('signIn', { method: 'browser' });
    const challenge = CodexChallengeSchema.safeParse('result' in start ? start.result : null);
    expect(challenge.success).toBe(true);
    if (challenge.success)
      expect(await call('signInCancel', { attempt: challenge.data.attempt })).toMatchObject({
        result: {},
      });
    expect(await call('signInKey', { apiKey: 'sk-dummy-test-key' })).toMatchObject({ result: {} });
    expect(await call('account')).toMatchObject({ result: { account: { kind: 'apiKey' } } });
    expect(await call('signOut')).toMatchObject({ result: {} });
    expect(await call('account')).toMatchObject({ result: { account: null } });
  } finally {
    dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

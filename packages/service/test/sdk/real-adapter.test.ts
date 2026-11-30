import { describe, expect, it, vi } from 'vitest';
import type {
  OneShotOptions,
  Options,
  SDKMessage,
  SDKUserMessage,
  StartOptions,
} from '../../src/sdk/adapter.js';
import {
  RealAdapter,
  USAGE_METHOD,
  usageReader,
  effortReader,
  type SdkApi,
} from '../../src/sdk/real-adapter.js';

/** A stand-in for the SDK's `Query`: an async generator plus the control methods. */
const fakeQuery = (messages: SDKMessage[]) => {
  async function* gen(): AsyncGenerator<SDKMessage, void> {
    for (const m of messages) yield m;
  }
  return Object.assign(gen(), {
    interrupt: vi.fn(async () => undefined),
    setModel: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    applyFlagSettings: vi.fn<(settings: Record<string, unknown>) => Promise<void>>(async () => {}),
    supportedCommands: vi.fn(async () => [{ name: 'review', description: '', argumentHint: '' }]),
    supportedModels: vi.fn(async () => []),
    accountInfo: vi.fn(async () => ({ apiProvider: 'firstParty' as const })),
    stopTask: vi.fn<(taskId: string) => Promise<void>>(async () => {}),
    mcpServerStatus: vi.fn(async () => [{ name: 'a', status: 'connected' as const }]),
    reconnectMcpServer: vi.fn<(name: string) => Promise<void>>(async () => {}),
    toggleMcpServer: vi.fn<(name: string, enabled: boolean) => Promise<void>>(async () => {}),
    mcpAuthenticate: vi.fn<(name: string, redirectUri?: string) => Promise<unknown>>(async () => ({
      authUrl: 'http://auth/x',
    })),
    mcpSubmitOAuthCallbackUrl: vi.fn<(name: string, url: string) => Promise<unknown>>(async () => ({
      ok: true,
    })),
    mcpClearAuth: vi.fn<(name: string) => Promise<unknown>>(async () => ({})),
    claudeAuthenticate: vi.fn<(loginWithClaudeAi: boolean) => Promise<unknown>>(async () => ({
      manualUrl: 'http://m',
      automaticUrl: 'http://a',
    })),
    claudeOAuthCallback: vi.fn<(code: string, state: string) => Promise<unknown>>(async () => ({})),
    claudeOAuthWaitForCompletion: vi.fn<() => Promise<unknown>>(async () => ({ done: true })),
    close: vi.fn(),
  });
};

const setup = (messages: SDKMessage[] = []) => {
  const q = fakeQuery(messages);
  const calls: { prompt: AsyncIterable<SDKUserMessage>; options: Options }[] = [];
  const sdk: SdkApi = {
    query: ((p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      calls.push(p);
      return q;
    }) as unknown as SdkApi['query'],
    listSessions: vi.fn(async () => []),
    getSessionInfo: vi.fn(async () => undefined),
    getSessionMessages: vi.fn(async () => []),
    forkSession: vi.fn(async () => ({ sessionId: 'new' })),
    importSessionToStore: vi.fn(async () => {}),
  };
  return { q, calls, sdk, adapter: new RealAdapter(sdk) };
};

const startOptions: StartOptions = {
  cwd: '/p',
  sessionId: '6f1c0e8e-1111-4222-8333-944455556666',
  env: { PATH: '/usr/bin' },
  claudePath: '/bin/claude',
  canUseTool: async () => ({ behavior: 'allow' }),
};

const userMessage = (text: string): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text }] },
  parent_tool_use_id: null,
});

describe('RealAdapter.start', () => {
  it('makes full access available to the picker but enters it only when explicitly selected', () => {
    const { adapter, calls } = setup();
    adapter.start(startOptions);
    adapter.start({ ...startOptions, permissionMode: 'bypassPermissions' });
    expect(calls[0]!.options.allowDangerouslySkipPermissions).toBe(true);
    expect(calls[0]!.options.permissionMode).toBeUndefined();
    expect(calls[1]!.options).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    });
  });
  it('calls query with buildQueryOptions and a streaming input queue', async () => {
    const { calls, adapter } = setup();
    const s = adapter.start(startOptions);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options).toMatchObject({
      cwd: '/p',
      sessionId: startOptions.sessionId,
      pathToClaudeCodeExecutable: '/bin/claude',
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      perTaskStopAffordance: true,
    });

    s.send(userMessage('one'));
    const it = calls[0]!.prompt[Symbol.asyncIterator]();
    await expect(it.next()).resolves.toEqual({ done: false, value: userMessage('one') });
    const pending = it.next();
    s.send(userMessage('two'));
    await expect(pending).resolves.toEqual({ done: false, value: userMessage('two') });
  });

  it('streams the query messages', async () => {
    const m1 = { type: 'system', subtype: 'init' } as unknown as SDKMessage;
    const m2 = { type: 'result', subtype: 'success' } as unknown as SDKMessage;
    const { adapter } = setup([m1, m2]);
    const s = adapter.start(startOptions);
    const seen: SDKMessage[] = [];
    for await (const m of s.messages) seen.push(m);
    expect(seen).toEqual([m1, m2]);
  });

  it('forwards control calls to the query', async () => {
    const { q, adapter } = setup();
    const s = adapter.start(startOptions);
    await s.interrupt();
    await s.setModel('sonnet');
    await s.setPermissionMode('plan');
    await s.stopTask('b1');
    expect(q.interrupt).toHaveBeenCalledOnce();
    expect(q.setModel).toHaveBeenCalledWith('sonnet');
    expect(q.setPermissionMode).toHaveBeenCalledWith('plan');
    expect(q.stopTask).toHaveBeenCalledWith('b1');
    await expect(s.supportedCommands()).resolves.toEqual([
      { name: 'review', description: '', argumentHint: '' },
    ]);
    await expect(s.supportedModels()).resolves.toEqual([]);
    await expect(s.accountInfo()).resolves.toEqual({ apiProvider: 'firstParty' });
  });

  it('forwards login controls to the query', async () => {
    const { q, adapter } = setup();
    const s = adapter.start({ cwd: '/p' } as never);
    await expect(s.login!.start()).resolves.toEqual({
      manualUrl: 'http://m',
      automaticUrl: 'http://a',
    });
    expect(q.claudeAuthenticate).toHaveBeenCalledWith(true);
    await s.login!.submit('c', 's');
    expect(q.claudeOAuthCallback).toHaveBeenCalledWith('c', 's');
    await expect(s.login!.wait()).resolves.toEqual({ done: true });
    expect(q.claudeOAuthWaitForCompletion).toHaveBeenCalledWith();
  });

  it('forwards MCP controls to the query', async () => {
    const { q, adapter } = setup();
    const s = adapter.start(startOptions);
    await expect(s.mcp!.status()).resolves.toEqual([{ name: 'a', status: 'connected' }]);
    await s.mcp!.reconnect('a');
    expect(q.reconnectMcpServer).toHaveBeenCalledWith('a');
    await s.mcp!.toggle('a', false);
    expect(q.toggleMcpServer).toHaveBeenCalledWith('a', false);
    await expect(s.mcp!.authenticate('a')).resolves.toEqual({ authUrl: 'http://auth/x' });
    expect(q.mcpAuthenticate).toHaveBeenCalledWith('a', undefined);
    await expect(s.mcp!.submitCallback('a', 'http://x/cb?code=1')).resolves.toEqual({ ok: true });
    expect(q.mcpSubmitOAuthCallbackUrl).toHaveBeenCalledWith('a', 'http://x/cb?code=1');
    await expect(s.mcp!.clearAuth('a')).resolves.toEqual({});
    expect(q.mcpClearAuth).toHaveBeenCalledWith('a');
  });

  it('close ends the input stream and closes the query; later sends are dropped', async () => {
    const { q, calls, adapter } = setup();
    const s = adapter.start(startOptions);
    const it = calls[0]!.prompt[Symbol.asyncIterator]();
    const pending = it.next();
    s.close();
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    expect(q.close).toHaveBeenCalledOnce();
    s.send(userMessage('late'));
    await expect(it.next()).resolves.toEqual({ done: true, value: undefined });
    s.close(); // idempotent
    expect(q.close).toHaveBeenCalledOnce();
  });
});

describe('RealAdapter session functions', () => {
  it('passes paging without a dir (all projects) and no undefined keys', async () => {
    const { sdk, adapter } = setup();
    await adapter.listSessions({ limit: 5 });
    await adapter.listSessions();
    expect(sdk.listSessions).toHaveBeenNthCalledWith(1, { limit: 5 });
    expect(sdk.listSessions).toHaveBeenNthCalledWith(2, {});
    await adapter.getSessionMessages('s1', { offset: 10, limit: 20 });
    await adapter.getSessionMessages('s1');
    expect(sdk.getSessionMessages).toHaveBeenNthCalledWith(1, 's1', { offset: 10, limit: 20 });
    expect(sdk.getSessionMessages).toHaveBeenNthCalledWith(2, 's1', {});
    await adapter.getSessionInfo('s1');
    expect(sdk.getSessionInfo).toHaveBeenCalledWith('s1');
  });

  it('reads a moved chat from its store, in its dir', async () => {
    const { sdk, adapter } = setup();
    const sessionStore = { append: async () => {}, load: async () => null };
    await adapter.listSessions({ limit: 5, dir: '/work/a', sessionStore });
    expect(sdk.listSessions).toHaveBeenCalledWith({ limit: 5, dir: '/work/a', sessionStore });
    await adapter.getSessionMessages('s1', { dir: '/work/a', sessionStore });
    expect(sdk.getSessionMessages).toHaveBeenCalledWith('s1', { dir: '/work/a', sessionStore });
    await adapter.getSessionInfo('s1', { dir: '/work/a', sessionStore });
    expect(sdk.getSessionInfo).toHaveBeenCalledWith('s1', { dir: '/work/a', sessionStore });
    // Without a store the local history is read across all projects.
    await adapter.getSessionMessages('s2', { dir: '/work/a' });
    expect(sdk.getSessionMessages).toHaveBeenLastCalledWith('s2', {});
  });

  it('forkSession passes upToMessageId only when given', async () => {
    const { sdk, adapter } = setup();
    await expect(adapter.forkSession('s1', { upToMessageId: 'u1' })).resolves.toEqual({
      sessionId: 'new',
    });
    await adapter.forkSession('s1', {});
    expect(sdk.forkSession).toHaveBeenNthCalledWith(1, 's1', { upToMessageId: 'u1' });
    expect(sdk.forkSession).toHaveBeenNthCalledWith(2, 's1', {});
  });

  it('importSession copies through importSessionToStore, dir only when given', async () => {
    const { sdk, adapter } = setup();
    const store = { append: async () => {}, load: async () => null };
    await adapter.importSession('s1', store, { dir: '/work/a', includeSubagents: true });
    await adapter.importSession('s2', store, { includeSubagents: true });
    expect(sdk.importSessionToStore).toHaveBeenNthCalledWith(1, 's1', store, {
      dir: '/work/a',
      includeSubagents: true,
    });
    expect(sdk.importSessionToStore).toHaveBeenNthCalledWith(2, 's2', store, {
      includeSubagents: true,
    });
  });

  it('importSession looks in every project when the session is not in its dir', async () => {
    const { sdk, adapter } = setup();
    const store = { append: async () => {}, load: async () => null };
    vi.mocked(sdk.importSessionToStore).mockImplementation(async (id, _s, o) => {
      if (o?.dir !== undefined)
        throw new Error(`Session ${id} not found in project directory for ${o.dir}`);
    });
    await adapter.importSession('s1', store, { dir: '/work/a', includeSubagents: true });
    expect(sdk.importSessionToStore).toHaveBeenLastCalledWith('s1', store, {
      includeSubagents: true,
    });
  });

  it('importSession passes on any other failure', async () => {
    const { sdk, adapter } = setup();
    const store = { append: async () => {}, load: async () => null };
    vi.mocked(sdk.importSessionToStore).mockRejectedValue(new Error('EACCES: permission denied'));
    await expect(
      adapter.importSession('s1', store, { dir: '/work/a', includeSubagents: true }),
    ).rejects.toThrow(/EACCES/);
    expect(sdk.importSessionToStore).toHaveBeenCalledTimes(1);
  });
});

// ── v1.2 C1: chat titles ──

describe('RealAdapter.oneShot', () => {
  const oneShot = (signal = new AbortController().signal): OneShotOptions => ({
    prompt: 'Title this',
    systemPrompt: 'Reply with only a title',
    model: 'haiku',
    cwd: '/p',
    env: { PATH: '/usr/bin' },
    claudePath: '/bin/claude',
    signal,
    sessionId: '0b0e8f6a-1111-4222-8333-944455556666',
  });
  const ok = { type: 'result', subtype: 'success', is_error: false, result: 'Login fix' };

  it('runs one string-prompt query with the one-shot options and returns the result text', async () => {
    const { q, calls, adapter } = setup([
      { type: 'system', subtype: 'init' } as unknown as SDKMessage,
      ok as unknown as SDKMessage,
    ]);
    await expect(adapter.oneShot(oneShot())).resolves.toBe('Login fix');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toBe('Title this');
    expect(calls[0]!.options).toMatchObject({
      persistSession: false,
      settingSources: [],
      tools: [],
      maxTurns: 1,
      model: 'haiku',
    });
    expect(q.close).toHaveBeenCalled();
  });

  it('rejects on an error result or a stream without a result', async () => {
    const failed = { type: 'result', subtype: 'error_max_turns', is_error: true };
    await expect(
      setup([failed as unknown as SDKMessage]).adapter.oneShot(oneShot()),
    ).rejects.toThrow(/error_max_turns/);
    const errorSuccess = { ...ok, is_error: true };
    await expect(
      setup([errorSuccess as unknown as SDKMessage]).adapter.oneShot(oneShot()),
    ).rejects.toThrow();
    await expect(setup([]).adapter.oneShot(oneShot())).rejects.toThrow(/no result/);
  });

  it("aborting the caller's signal aborts the query", async () => {
    const { calls, adapter } = setup([ok as unknown as SDKMessage]);
    const ac = new AbortController();
    const done = adapter.oneShot(oneShot(ac.signal));
    const sdkAbort = calls[0]!.options.abortController!;
    expect(sdkAbort.signal.aborted).toBe(false);
    ac.abort();
    expect(sdkAbort.signal.aborted).toBe(true);
    await done.catch(() => {});
  });

  it('an already aborted signal never starts a query', async () => {
    const { calls, adapter } = setup([ok as unknown as SDKMessage]);
    const ac = new AbortController();
    ac.abort();
    await expect(adapter.oneShot(oneShot(ac.signal))).rejects.toThrow(/aborted/);
    expect(calls).toHaveLength(0);
  });
});

describe('RealAdapter.oneShot (fix round 1)', () => {
  const opts = (signal: AbortSignal): OneShotOptions => ({
    prompt: 'Title this',
    systemPrompt: 'Reply with only a title',
    model: 'haiku',
    cwd: '/p',
    env: { PATH: '/usr/bin' },
    claudePath: '/bin/claude',
    signal,
    sessionId: '0b0e8f6a-1111-4222-8333-944455556666',
  });

  it('rejects when an assistant message carried an API error, even if the result says success', async () => {
    const apiError = {
      type: 'assistant',
      error: 'authentication_failed',
      message: { content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] },
    };
    const success = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Invalid API key · Please run /login',
    };
    const { adapter } = setup([apiError, success] as unknown as SDKMessage[]);
    await expect(adapter.oneShot(opts(new AbortController().signal))).rejects.toThrow(
      /authentication_failed/,
    );
  });

  it('a query that throws at once leaves no abort listener behind', async () => {
    const { sdk, adapter } = setup();
    sdk.query = (() => {
      throw new Error('spawn failed');
    }) as unknown as SdkApi['query'];
    const signal = new AbortController().signal;
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    await expect(adapter.oneShot(opts(signal))).rejects.toThrow(/spawn failed/);
    expect(add.mock.calls.length).toBe(remove.mock.calls.length);
  });
});

// ── v1.3 B: usage reading ────────────────────────────────────────────────────

describe('RealAdapter usage reading', () => {
  it('feature-detects the experimental usage call and skips the behaviours scan', async () => {
    const { q, adapter } = setup();
    const answer = { rate_limits_available: true, rate_limits: {} };
    const read = vi.fn(async () => answer);
    Object.assign(q, { [USAGE_METHOD]: read });
    const session = adapter.start(startOptions);
    expect(session.usage).toBeTypeOf('function');
    await expect(session.usage!()).resolves.toBe(answer);
    expect(read).toHaveBeenCalledWith({ skipBehaviors: true });
  });

  it('offers no reading when the SDK has none', () => {
    const { adapter } = setup();
    expect(adapter.start(startOptions).usage).toBeUndefined();
    expect(usageReader({})).toBeUndefined();
  });
});

describe('effective effort reading', () => {
  it('reads the applied effort instead of the configured request', async () => {
    const { q, adapter } = setup();
    const read = vi.fn(async function (this: unknown) {
      expect(this).toBe(q);
      return { settings: { effortLevel: 'max' }, applied: { effort: 'high' } };
    });
    Object.assign(q, { getSettings: read });
    await expect(adapter.start(startOptions).getEffort!()).resolves.toBe('high');
    expect(read).toHaveBeenCalledWith();
  });
  it('distinguishes explicitly unapplied effort from an unsupported reader or response', async () => {
    expect(effortReader({})).toBeUndefined();
    await expect(
      effortReader({ getSettings: async () => ({ applied: { effort: null } }) })!(),
    ).resolves.toBeNull();
    await expect(
      effortReader({ getSettings: async () => ({ settings: { effortLevel: 'high' } }) })!(),
    ).resolves.toBeUndefined();
  });
  it('reports a numeric budget as a number, so no old named level lingers', async () => {
    await expect(
      effortReader({ getSettings: async () => ({ applied: { effort: 31999 } }) })!(),
    ).resolves.toBe(31999);
  });
  it('applies effort through the session-scoped flag settings', async () => {
    const { q, adapter } = setup();
    const session = adapter.start(startOptions);
    await session.applyEffort!('max');
    expect(q.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'max' });
    await expect(session.applyEffort!('minimal')).rejects.toThrow('Unsupported Claude effort');
    expect(q.applyFlagSettings).toHaveBeenCalledTimes(1);
  });
});

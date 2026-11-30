import { describe, expect, it, vi } from 'vitest';
import { ExternalPoller, type ExternalSession } from '../../src/external/poller.js';
import { registerExternalHandlers, makeResumeChecker } from '../../src/server/handlers/external.js';
import { Router } from '../../src/server/router.js';

const NOW = 5_000_000;
const AGENTS = [
  {
    id: 'abc12345',
    cwd: '/p',
    kind: 'background',
    startedAt: 1,
    sessionId: 'bg',
    state: 'working',
  },
  { pid: 9, cwd: '/p', kind: 'interactive', startedAt: 1, sessionId: 'term', status: 'idle' },
  { id: 'dead0000', cwd: '/p', kind: 'background', startedAt: 1, sessionId: 'fin', state: 'done' },
];

const setup = (run: () => Promise<string>, withPoller = true) => {
  const poller = new ExternalPoller(
    run,
    () => new Set(),
    () => {},
  );
  const router = new Router();
  registerExternalHandlers(router, {
    ...(withPoller ? { poller } : {}),
    lastModifiedOf: (id) => (id === 'recent' ? NOW - 5_000 : undefined),
    claude: () => ({ path: '/bin/claude', version: '2.1.314' }),
    indexing: () => ({ done: 3, total: 9 }),
    now: () => NOW,
  });
  const call = async (method: string, params: unknown = {}) => {
    const r = await router.dispatch({ id: 1, method, params } as never, {
      clientId: 'c',
      origin: 'local',
    });
    if ('error' in r) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.result as Record<string, unknown>;
  };
  return { poller, call };
};

describe('external handlers', () => {
  const CODEX_ID = 'codex-11111111-2222-4333-8444-555555555555';
  /** A poller whose shared Codex runtime answers `codex()` (a throw: unreachable). */
  const codexPoller = (codex: () => Promise<ExternalSession[]>) =>
    new ExternalPoller(
      async () => '[]',
      () => new Set(),
      () => {},
      { codexEnabled: () => true, codex },
    );

  it('resumes an unchanged idle-reclaimed Codex chat without asking when the shared runtime answered', async () => {
    const unchanged = vi.fn(async () => true);
    const check = makeResumeChecker({
      poller: codexPoller(async () => []),
      lastModifiedOf: () => NOW - 1,
      now: () => NOW,
      canResumeAutomatically: unchanged,
    });
    expect(await check(CODEX_ID)).toMatchObject({ status: 'ok', recentlyModified: false });
    unchanged.mockResolvedValue(false);
    expect(await check(CODEX_ID)).toMatchObject({ status: 'unverified', recentlyModified: true });
  });

  it('asks as usual when the shared Codex runtime cannot be reached, even with unchanged history', async () => {
    const unchanged = vi.fn(async () => true);
    for (const poller of [
      undefined,
      codexPoller(async () => {
        throw new Error('socket refused');
      }),
    ]) {
      const check = makeResumeChecker({
        ...(poller ? { poller } : {}),
        lastModifiedOf: () => NOW - 1,
        now: () => NOW,
        canResumeAutomatically: unchanged,
      });
      expect(await check(CODEX_ID)).toMatchObject({
        status: 'unverified',
        reason: expect.stringContaining('cannot access the shared Codex runtime'),
        recentlyModified: true,
      });
    }
    // The history is read alongside the poll, but only where a poll can answer.
    expect(unchanged).toHaveBeenCalledTimes(1);
  });

  it('still blocks a Codex chat reported in another process despite an unchanged idle checkpoint', async () => {
    const unchanged = vi.fn(async () => true);
    const check = makeResumeChecker({
      poller: codexPoller(async () => [
        { sessionId: CODEX_ID, cwd: '/p', kind: 'codex', startedAt: 1, status: 'busy', raw: {} },
      ]),
      lastModifiedOf: () => 1,
      now: () => NOW,
      canResumeAutomatically: unchanged,
    });
    expect(await check(CODEX_ID)).toMatchObject({ status: 'blocked' });
  });

  it('skips the idle shortcut for a caller that only needs blocked', async () => {
    const unchanged = vi.fn(async () => true);
    const check = makeResumeChecker({
      poller: codexPoller(async () => []),
      lastModifiedOf: () => 1,
      now: () => NOW,
      canResumeAutomatically: unchanged,
    });
    expect(await check(CODEX_ID, { shortcut: false })).toMatchObject({ status: 'unverified' });
    expect(unchanged).not.toHaveBeenCalled();
  });

  it('reports a failed history read only when the shortcut was possible', async () => {
    const errors: string[] = [];
    let open: ExternalSession[] = [];
    const check = makeResumeChecker({
      poller: codexPoller(async () => open),
      lastModifiedOf: () => 1,
      now: () => NOW,
      canResumeAutomatically: async () => {
        throw new Error('history read failed');
      },
      onError: (_err, context) => errors.push(context),
    });
    expect(await check(CODEX_ID)).toMatchObject({ status: 'unverified' });
    expect(errors).toEqual([`check paused history (session ${CODEX_ID})`]);
    open = [
      { sessionId: CODEX_ID, cwd: '/p', kind: 'codex', startedAt: 1, status: 'busy', raw: {} },
    ];
    expect(await check(CODEX_ID)).toMatchObject({ status: 'blocked' });
    expect(errors).toHaveLength(1);
  });

  it('chat.resumeCheck polls fresh and blocks live sessions', async () => {
    const run = vi.fn(async () => JSON.stringify(AGENTS));
    const t = setup(run);
    expect(await t.call('chat.resumeCheck', { sessionId: 'bg' })).toMatchObject({
      status: 'blocked',
    });
    expect(await t.call('chat.resumeCheck', { sessionId: 'term' })).toMatchObject({
      status: 'blocked',
    });
    expect(await t.call('chat.resumeCheck', { sessionId: 'fin' })).toMatchObject({ status: 'ok' });
    expect(await t.call('chat.resumeCheck', { sessionId: 'nope' })).toMatchObject({ status: 'ok' });
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('chat.resumeCheck still checks on demand when externalPolling is off', async () => {
    const poller = new ExternalPoller(
      async () => JSON.stringify(AGENTS),
      () => new Set(),
      () => {},
      { enabled: () => false },
    );
    const router = new Router();
    registerExternalHandlers(router, {
      poller,
      lastModifiedOf: () => undefined,
      claude: () => undefined,
      indexing: () => ({ done: 0, total: 0 }),
      now: () => NOW,
    });
    const call = async (sessionId: string) => {
      const r = await router.dispatch(
        { id: 1, method: 'chat.resumeCheck', params: { sessionId } } as never,
        { clientId: 'c', origin: 'local' },
      );
      return 'result' in r ? r.result : r;
    };
    expect(await call('bg')).toMatchObject({ status: 'blocked' });
    expect(await call('fin')).toMatchObject({ status: 'ok' });
  });

  it('chat.resumeCheck is unverified when claude agents fails, and flags recent edits', async () => {
    const t = setup(async () => {
      throw new Error('boom');
    });
    expect(await t.call('chat.resumeCheck', { sessionId: 'recent' })).toMatchObject({
      status: 'unverified',
      recentlyModified: true,
    });
    expect(await t.call('chat.resumeCheck', { sessionId: 'old' })).toMatchObject({
      status: 'unverified',
      recentlyModified: false,
    });
  });

  it('chat.resumeCheck is unverified without a poller', async () => {
    const t = setup(async () => '[]', false);
    expect(await t.call('chat.resumeCheck', { sessionId: 'x' })).toMatchObject({
      status: 'unverified',
    });
  });

  it('chat.resumeCommand attaches background sessions', async () => {
    const t = setup(async () => JSON.stringify(AGENTS));
    await t.poller.refresh();
    expect(await t.call('chat.resumeCommand', { sessionId: 'bg' })).toEqual({
      command: 'claude attach abc12345',
    });
    expect(await t.call('chat.resumeCommand', { sessionId: 'term' })).toEqual({
      command: 'claude --resume term',
    });
  });

  it('ui.visibility forwards to the poller', async () => {
    const t = setup(async () => '[]');
    const spy = vi.spyOn(t.poller, 'setVisible');
    await t.call('ui.visibility', { visible: false });
    expect(spy).toHaveBeenCalledWith(false);
  });

  it('system.status reports claude, external availability and indexing', async () => {
    const t = setup(async () => '[]');
    await t.poller.refresh();
    expect(await t.call('system.status')).toEqual({
      claude: { found: true, path: '/bin/claude', version: '2.1.314' },
      externalAvailable: true,
      indexing: { done: 3, total: 9 },
    });
  });
});

describe('system.status with Codex', () => {
  it("says external Claude sessions are unavailable when only Codex's runtime answers", async () => {
    const poller = new ExternalPoller(
      async () => {
        throw new Error('claude agents is not available');
      },
      () => new Set(),
      () => {},
      { codexEnabled: () => true, codex: async () => [] },
    );
    const router = new Router();
    registerExternalHandlers(router, {
      poller,
      lastModifiedOf: () => undefined,
      claude: () => ({ path: '/bin/claude', version: '2.1.314' }),
      indexing: () => ({ done: 0, total: 0 }),
      requireCodex: async () => {},
    });
    await poller.refresh();
    const r = await router.dispatch({ id: 1, method: 'system.status', params: {} } as never, {
      clientId: 'c',
      origin: 'local',
    });
    if ('error' in r) throw new Error(r.error.message);
    expect(r.result).toMatchObject({
      externalAvailable: false,
      codex: { found: true, externalAvailable: true },
    });
  });
});

describe('external.stop', () => {
  const stopSetup = (
    agents: unknown[] = AGENTS,
    stopFails = false,
    end: {
      fails?: boolean;
      staysListed?: boolean;
      backgroundStaysListed?: boolean;
      backgroundDisappears?: boolean;
      claudeUnavailableAfterStop?: boolean;
      codex?: ExternalSession[];
    } = {},
  ) => {
    let listed = agents;
    let stopped = false;
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === 'stop') {
        stopped = true;
        if (stopFails) throw new Error('claude stop exited with code 1');
        if (end.backgroundStaysListed) return "couldn't confirm the session was stopped";
        listed = listed.flatMap((entry) => {
          const e = entry as { id?: string };
          if (e.id !== args[1]) return [entry];
          return end.backgroundDisappears ? [] : [{ ...e, state: 'stopped' }];
        });
        return '';
      }
      if (stopped && end.claudeUnavailableAfterStop) throw new Error('Claude unavailable');
      return JSON.stringify(listed);
    });
    // Ending a process takes it off `claude agents`, as Claude Code's registry does.
    const endProcess = vi.fn(async (pid: number) => {
      if (end.fails) throw new Error('Access is denied.');
      if (!end.staysListed) listed = listed.filter((e) => (e as { pid?: number }).pid !== pid);
    });
    const poller = new ExternalPoller(
      run,
      () => new Set(),
      () => {},
      { codex: async () => end.codex ?? [], codexEnabled: () => true },
    );
    const router = new Router();
    registerExternalHandlers(router, {
      poller,
      run,
      endProcess,
      stopWaitMs: 50,
      lastModifiedOf: () => undefined,
      claude: () => ({ path: '/bin/claude', version: '2.1.314' }),
      indexing: () => ({ done: 0, total: 0 }),
      now: () => NOW,
    });
    const stop = async (sessionId: string) => {
      const r = await router.dispatch(
        { id: 1, method: 'external.stop', params: { sessionId } } as never,
        { clientId: 'c', origin: 'local' },
      );
      return 'result' in r ? { ok: r.result } : { code: r.error.code, message: r.error.message };
    };
    return { run, stop, endProcess };
  };

  it('stops a background session with claude stop <short id>', async () => {
    const t = stopSetup();
    expect(await t.stop('bg')).toEqual({ ok: {} });
    expect(t.run).toHaveBeenCalledWith(['stop', 'abc12345']);
  });

  it('does not report success when claude stop exits zero but the background session remains blocked', async () => {
    const t = stopSetup(AGENTS, false, { backgroundStaysListed: true });
    expect(await t.stop('bg')).toMatchObject({
      code: 'STOP_PENDING',
      message: expect.stringMatching(/background session.*not been confirmed/),
    });
  });

  it('does not confirm a Claude stop from a healthy Codex list when Claude becomes unavailable', async () => {
    const t = stopSetup(AGENTS, false, { claudeUnavailableAfterStop: true });
    expect(await t.stop('bg')).toMatchObject({ code: 'STOP_PENDING' });
  });

  it.each([
    ['background first', false],
    ['terminal first', true],
  ])(
    'stops the background entry, not a terminal open on the same session (%s), and waits only for it',
    async (_, terminalFirst) => {
      const terminal = {
        pid: 77,
        cwd: '/p',
        kind: 'interactive',
        startedAt: 1,
        sessionId: 'bg',
        status: 'idle',
      };
      const t = stopSetup(terminalFirst ? [terminal, AGENTS[0]] : [AGENTS[0], terminal]);
      expect(await t.stop('bg')).toEqual({ ok: {} });
      expect(t.run).toHaveBeenCalledWith(['stop', 'abc12345']);
      expect(t.endProcess).not.toHaveBeenCalled();
    },
  );

  it('refuses a Codex thread as not stoppable here, not as not running', async () => {
    const codexId = 'codex-0123abcd-0123-4567-89ab-0123456789ab';
    const t = stopSetup(AGENTS, false, {
      codex: [
        { sessionId: codexId, cwd: '/p', kind: 'codex', startedAt: 1, status: 'waiting', raw: {} },
      ],
    });
    expect(await t.stop(codexId)).toMatchObject({
      code: 'NOT_STOPPABLE',
      message: expect.stringMatching(/Stop it in the application running it/),
    });
    expect(t.run).not.toHaveBeenCalledWith(expect.arrayContaining(['stop']));
    // A Claude session id is still looked up in Claude Code's list only.
    expect(await t.stop('nope')).toMatchObject({ code: 'NOT_EXTERNAL' });
  });

  it('answers for a Codex thread without Claude Code: not stoppable, or Codex unavailable', async () => {
    const codexId = 'codex-0123abcd-0123-4567-89ab-0123456789ab';
    const stopWithout = async (codex: () => Promise<ExternalSession[]>) => {
      const poller = new ExternalPoller(
        async () => {
          throw new Error('Claude Code is not available');
        },
        () => new Set(),
        () => {},
        { codex, codexEnabled: () => true },
      );
      const router = new Router();
      // No `run` and Claude Code not usable: only Codex's runtime answers.
      registerExternalHandlers(router, {
        poller,
        externalUsable: () => false,
        lastModifiedOf: () => undefined,
        claude: () => undefined,
        indexing: () => ({ done: 0, total: 0 }),
      });
      const r = await router.dispatch(
        { id: 1, method: 'external.stop', params: { sessionId: codexId } } as never,
        { clientId: 'c', origin: 'local' },
      );
      return 'error' in r ? { code: r.error.code, message: r.error.message } : { ok: r.result };
    };
    expect(
      await stopWithout(async () => [
        { sessionId: codexId, cwd: '/p', kind: 'codex', startedAt: 1, status: 'busy', raw: {} },
      ]),
    ).toMatchObject({ code: 'NOT_STOPPABLE', message: expect.stringMatching(/Codex thread/) });
    expect(await stopWithout(async () => [])).toMatchObject({ code: 'NOT_EXTERNAL' });
    expect(
      await stopWithout(async () => {
        throw new Error('Codex shared runtime is unavailable');
      }),
    ).toMatchObject({ code: 'EXTERNAL_UNAVAILABLE', message: expect.stringMatching(/Codex/) });
  });

  it('accepts a background session disappearing after stop', async () => {
    const t = stopSetup(AGENTS, false, { backgroundDisappears: true });
    expect(await t.stop('bg')).toEqual({ ok: {} });
  });

  it('ends a session another process holds (a terminal, an editor) by its pid', async () => {
    const t = stopSetup();
    expect(await t.stop('term')).toEqual({ ok: {} });
    expect(t.endProcess).toHaveBeenCalledWith(9);
    expect(t.run).not.toHaveBeenCalledWith(expect.arrayContaining(['stop']));
  });

  it('reports a process that is still listed after ending it', async () => {
    const t = stopSetup(AGENTS, false, { staysListed: true });
    expect(await t.stop('term')).toMatchObject({
      code: 'STOP_PENDING',
      message: expect.stringMatching(/signal was sent to process 9.*not been confirmed/),
    });
  });

  it('reports a process that could not be ended', async () => {
    const t = stopSetup(AGENTS, false, { fails: true });
    expect(await t.stop('term')).toMatchObject({
      code: 'STOP_FAILED',
      message: expect.stringMatching(/Access is denied/),
    });
  });

  it('refuses an interactive session listed without a pid', async () => {
    const t = stopSetup([{ cwd: '/p', kind: 'interactive', startedAt: 1, sessionId: 'nopid' }]);
    expect(await t.stop('nopid')).toMatchObject({ code: 'NOT_STOPPABLE' });
    expect(t.endProcess).not.toHaveBeenCalled();
  });

  it('refuses a session that is not running outside Threadgarden', async () => {
    const t = stopSetup();
    expect(await t.stop('nope')).toMatchObject({ code: 'NOT_EXTERNAL' });
  });

  it('refuses a short id that could be read as an option', async () => {
    const t = stopSetup([
      {
        id: '-rf',
        cwd: '/p',
        kind: 'background',
        startedAt: 1,
        sessionId: 'evil',
        state: 'working',
      },
    ]);
    expect(await t.stop('evil')).toMatchObject({ code: 'NOT_STOPPABLE' });
    expect(t.run).not.toHaveBeenCalledWith(expect.arrayContaining(['stop']));
  });

  it('reports a failed claude stop', async () => {
    const t = stopSetup(AGENTS, true);
    expect(await t.stop('bg')).toMatchObject({ code: 'STOP_FAILED' });
  });

  it('is unavailable without a way to run claude', async () => {
    const router = new Router();
    registerExternalHandlers(router, {
      lastModifiedOf: () => undefined,
      claude: () => undefined,
      indexing: () => ({ done: 0, total: 0 }),
    });
    const r = await router.dispatch(
      { id: 1, method: 'external.stop', params: { sessionId: 'bg' } } as never,
      { clientId: 'c', origin: 'local' },
    );
    expect('error' in r && r.error.code).toBe('EXTERNAL_UNAVAILABLE');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanUseTool, HookInput, OneShotOptions, StartOptions } from '../../src/sdk/adapter.js';
import {
  buildOneShotOptions,
  buildQueryOptions,
  buildSessionEnv,
  WINDOWS_API_KEY_VARIABLE,
} from '../../src/sdk/real-adapter.js';
import { CLAUDE_APPEND, TG_READ_TOOLS } from '../../src/chat/tg-tools.js';

const canUseTool: CanUseTool = async () => ({ behavior: 'allow' });

const start = (over: Partial<StartOptions> = {}): StartOptions => ({
  cwd: '/work/proj',
  env: { PATH: '/usr/bin', HOME: '/home/u' },
  claudePath: '/home/u/.local/bin/claude',
  canUseTool,
  ...over,
});

describe('buildQueryOptions', () => {
  beforeEach(() => vi.stubGlobal('process', { ...process, getuid: () => 1000 }));
  afterEach(() => vi.unstubAllGlobals());
  it('buildQueryOptions sets preset system prompt, settingSources user/project/local, includePartialMessages, pathToClaudeCodeExecutable', () => {
    const o = buildQueryOptions(start());
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
    expect(o.settingSources).toEqual(['user', 'project', 'local']);
    expect(o.includePartialMessages).toBe(true);
    expect(o.pathToClaudeCodeExecutable).toBe('/home/u/.local/bin/claude');
    expect(o.cwd).toBe('/work/proj');
    expect(o.canUseTool).toBe(canUseTool);
  });

  it('buildQueryOptions never sets clientComposed', () => {
    const o = buildQueryOptions(
      start({ model: 'opus', effort: 'high', permissionMode: 'plan', sessionId: 'x' }),
    ) as Record<string, unknown>;
    expect(o).not.toHaveProperty('clientComposed');
    expect(o).not.toHaveProperty('client_composed');
    // The SDK 0.3.314 name of the same switch.
    expect(o).not.toHaveProperty('verbatimPrompts');
  });

  it('asks `mayRun` before a prompt runs, and blocks the ones it refuses', async () => {
    const asked: unknown[] = [];
    const gate = (answer: () => Promise<boolean>) => {
      const o = buildQueryOptions(
        start({
          mayRun: (prompt, source) => {
            asked.push([prompt, source]);
            return answer();
          },
        }),
      );
      const run = o.hooks!.UserPromptSubmit![0]!.hooks[0]!;
      const input = { hook_event_name: 'UserPromptSubmit', prompt: 'check' } as HookInput;
      return run(input, undefined, { signal: new AbortController().signal });
    };
    expect(await gate(async () => true)).toEqual({});
    expect(await gate(async () => false)).toMatchObject({
      decision: 'block',
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
    });
    expect(await gate(() => Promise.reject(new Error('broken')))).toEqual({});
    expect(asked[0]).toEqual(['check', undefined]);
    expect(buildQueryOptions(start())).not.toHaveProperty('hooks');
  });

  it('sets exactly the documented keys and nothing else', () => {
    const o = buildQueryOptions(start());
    expect(Object.keys(o).sort()).toEqual(
      [
        'allowDangerouslySkipPermissions',
        'canUseTool',
        'cwd',
        'env',
        'includePartialMessages',
        'pathToClaudeCodeExecutable',
        'perTaskStopAffordance',
        'settingSources',
        'systemPrompt',
      ].sort(),
    );
  });

  describe('in Threadgarden (a chat it runs)', () => {
    const tg = { openTabs: () => ['src/a.ts'] };

    it('appends the Threadgarden text to the claude_code preset', () => {
      const o = buildQueryOptions(start({ threadgarden: tg }));
      expect(o.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        append: CLAUDE_APPEND,
      });
    });

    it('adds the threadgarden SDK server, its read-only tools always loaded and allowed', () => {
      const o = buildQueryOptions(start({ threadgarden: tg }));
      const server = o.mcpServers?.threadgarden_app as { type: string; name: string } | undefined;
      expect(server).toMatchObject({ type: 'sdk', name: 'threadgarden_app' });
      expect(o.allowedTools).toEqual(TG_READ_TOOLS);
      // Each start gets its own server: one MCP server instance serves one process.
      const again = buildQueryOptions(start({ threadgarden: tg }));
      expect(again.mcpServers?.threadgarden_app).not.toBe(o.mcpServers?.threadgarden_app);
    });

    it('allows its tools without asking, and asks for every other tool as before', async () => {
      const asked: string[] = [];
      const inner: CanUseTool = async (name) => {
        asked.push(name);
        return { behavior: 'deny', message: 'no' };
      };
      const o = buildQueryOptions(start({ threadgarden: tg, canUseTool: inner }));
      const opts = { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' };
      const input = { path: 'src/a.ts' };
      await expect(
        o.canUseTool!('mcp__threadgarden_app__suggest_open', input, opts as never),
      ).resolves.toEqual({ behavior: 'allow', updatedInput: input });
      await expect(
        o.canUseTool!('mcp__threadgarden_app__list_processes', {}, opts as never),
      ).resolves.toMatchObject({ behavior: 'allow' });
      expect(asked).toEqual([]);
      // The tools that change something ask, as any other tool does.
      for (const name of [
        'mcp__threadgarden_app__save_process',
        'mcp__threadgarden_app__delete_process',
        'mcp__threadgarden_app__order_processes',
        'mcp__threadgarden_app__schedule_followup',
      ]) {
        await expect(o.canUseTool!(name, {}, opts as never)).resolves.toMatchObject({
          behavior: 'deny',
        });
      }
      expect(asked).toHaveLength(4);
      asked.length = 0;
      await expect(o.canUseTool!('Bash', {}, opts as never)).resolves.toMatchObject({
        behavior: 'deny',
      });
      expect(asked).toEqual(['Bash']);
      // A project server whose name starts like ours is asked about like any other.
      for (const name of [
        'mcp__threadgarden_app__x__suggest_open',
        'mcp__threadgarden_app__suggest_open_all',
        'mcp__threadgarden__suggest_open',
      ]) {
        await o.canUseTool!(name, input, opts as never);
      }
      expect(asked).toEqual([
        'Bash',
        'mcp__threadgarden_app__x__suggest_open',
        'mcp__threadgarden_app__suggest_open_all',
        'mcp__threadgarden__suggest_open',
      ]);
    });

    it('leaves a start outside Threadgarden (the sign-in helper) as it was', () => {
      const o = buildQueryOptions(start());
      expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
      expect(o).not.toHaveProperty('mcpServers');
      expect(o).not.toHaveProperty('allowedTools');
    });
  });

  it('asks for prompt suggestions only when the setting is on', () => {
    expect(buildQueryOptions(start())).not.toHaveProperty('promptSuggestions');
    expect(buildQueryOptions(start({ promptSuggestions: false }))).not.toHaveProperty(
      'promptSuggestions',
    );
    expect(buildQueryOptions(start({ promptSuggestions: true })).promptSuggestions).toBe(true);
  });

  it('passes extra readable folders only when there are some', () => {
    expect(buildQueryOptions(start())).not.toHaveProperty('additionalDirectories');
    expect(buildQueryOptions(start({ additionalDirectories: [] }))).not.toHaveProperty(
      'additionalDirectories',
    );
    expect(
      buildQueryOptions(start({ additionalDirectories: ['/data/handoffs/x'] }))
        .additionalDirectories,
    ).toEqual(['/data/handoffs/x']);
  });

  it('declares the per-task stop affordance, so Stop / Esc on a turn spares background tasks', () => {
    // SDK 0.3.314 Options.perTaskStopAffordance: without it, an interrupt on an
    // open-input session kills every background task (the CLI fails closed).
    expect(buildQueryOptions(start()).perTaskStopAffordance).toBe(true);
    expect(buildQueryOptions(start({ resume: 'abc' })).perTaskStopAffordance).toBe(true);
  });

  it('allows bypassPermissions on non-root sessions, so a running chat can switch to it', () => {
    // SDK 0.3.314: bypassPermissions needs this opt-in at start, also for a later setPermissionMode.
    expect(buildQueryOptions(start()).allowDangerouslySkipPermissions).toBe(true);
    expect(buildQueryOptions(start({ resume: 'abc' })).allowDangerouslySkipPermissions).toBe(true);
    const bypass = buildQueryOptions(start({ permissionMode: 'bypassPermissions' }));
    expect(bypass).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    });
  });

  it('omits the bypass opt-in for root on both new and resumed sessions', () => {
    process.getuid = () => 0;
    expect(buildQueryOptions(start())).not.toHaveProperty('allowDangerouslySkipPermissions');
    expect(buildQueryOptions(start({ resume: 'abc', permissionMode: 'plan' }))).toMatchObject({
      resume: 'abc',
      permissionMode: 'plan',
    });
    expect(buildQueryOptions(start({ resume: 'abc' }))).not.toHaveProperty(
      'allowDangerouslySkipPermissions',
    );
    // An explicit mode is never silently downgraded, even if the CLI will reject it.
    expect(buildQueryOptions(start({ permissionMode: 'bypassPermissions' })).permissionMode).toBe(
      'bypassPermissions',
    );
  });

  it('keeps the opt-in on platforms without a Unix uid API', () => {
    Reflect.deleteProperty(process, 'getuid');
    expect(buildQueryOptions(start()).allowDangerouslySkipPermissions).toBe(true);
  });

  it('passes model, effort and permission mode only when chosen', () => {
    const o = buildQueryOptions(
      start({ model: 'claude-opus-5-5', effort: 'max', permissionMode: 'acceptEdits' }),
    );
    expect(o).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'max',
      permissionMode: 'acceptEdits',
    });
    const bare = buildQueryOptions(start());
    expect(bare).not.toHaveProperty('model');
    expect(bare).not.toHaveProperty('effort');
    expect(bare).not.toHaveProperty('permissionMode');
  });

  it('forwards the pre-generated session id for a new chat', () => {
    const o = buildQueryOptions(start({ sessionId: '6f1c0e8e-1111-4222-8333-944455556666' }));
    expect(o.sessionId).toBe('6f1c0e8e-1111-4222-8333-944455556666');
    expect(o).not.toHaveProperty('resume');
  });

  it('uses resume alone when resuming (the SDK rejects sessionId with resume)', () => {
    const o = buildQueryOptions(start({ resume: 'abc', sessionId: 'abc' }));
    expect(o.resume).toBe('abc');
    expect(o).not.toHaveProperty('sessionId');
    expect(o).not.toHaveProperty('forkSession');
  });

  it('resumes a moved chat from its store, and never passes one otherwise', () => {
    const sessionStore = { append: async () => {}, load: async () => null };
    expect(buildQueryOptions(start({ resume: 'abc', sessionStore })).sessionStore).toBe(
      sessionStore,
    );
    expect(buildQueryOptions(start({ resume: 'abc' }))).not.toHaveProperty('sessionStore');
    expect(buildQueryOptions(start({ sessionId: 'abc', sessionStore }))).not.toHaveProperty(
      'sessionStore',
    );
  });

  it('passes the session env and asks the CLI to report startup failures as results', () => {
    const o = buildQueryOptions(start({ env: { PATH: '/x', ANTHROPIC_API_KEY: 'k' } }));
    expect(o.env).toEqual({
      PATH: '/x',
      ANTHROPIC_API_KEY: 'k',
      CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
    });
  });
});

describe('buildSessionEnv', () => {
  it('buildSessionEnv keeps PATH and sets ANTHROPIC_API_KEY only when given', () => {
    const base = { PATH: '/usr/bin', HOME: '/home/u', LANG: 'C' };
    const inherit = buildSessionEnv(base, null);
    expect(inherit).toEqual(base);
    expect(inherit).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(inherit).not.toBe(base);

    const keyed = buildSessionEnv(base, 'sk-test');
    expect(keyed).toEqual({ ...base, ANTHROPIC_API_KEY: 'sk-test' });
    expect(base).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  // An ANTHROPIC_API_KEY left in the shell would bill the API: SDK sessions use
  // it without the approval prompt interactive Claude Code shows. Only the key
  // set in Threadgarden's settings reaches a session.
  it('drops an inherited ANTHROPIC_API_KEY, so only the key set in Threadgarden is used', () => {
    const shell = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'from-shell' };
    const inherit = buildSessionEnv(shell, null);
    expect(inherit).toEqual({ PATH: '/usr/bin' });
    expect(inherit).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(shell.ANTHROPIC_API_KEY).toBe('from-shell');

    expect(buildSessionEnv(shell, 'threadgarden')).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'threadgarden',
    });
  });

  // A headless machine's environment is its systemd unit, set on purpose, and
  // Threadgarden's own key never reaches it: the key is kept there.
  it('keeps an inherited ANTHROPIC_API_KEY for a headless service', () => {
    const unit = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'from-unit' };
    expect(buildSessionEnv(unit, null, { keepInheritedKey: true })).toEqual(unit);
    expect(buildSessionEnv(unit, 'threadgarden', { keepInheritedKey: true })).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'threadgarden',
    });
    expect(buildSessionEnv(unit, null, { keepInheritedKey: false })).toEqual({ PATH: '/usr/bin' });
  });

  // A native Windows worker runs with the user's whole environment: a key set there
  // for another tool must not bill its chats; only one set for Threadgarden does.
  it('takes a native Windows worker’s key only from THREADGARDEN_ANTHROPIC_API_KEY', () => {
    const user = { Path: 'C:\\bin', ANTHROPIC_API_KEY: 'for-another-tool' };
    const keyFrom = WINDOWS_API_KEY_VARIABLE;
    expect(buildSessionEnv(user, null, { keyFrom })).toEqual({ Path: 'C:\\bin' });
    expect(
      buildSessionEnv({ ...user, THREADGARDEN_ANTHROPIC_API_KEY: 'for-threadgarden' }, null, {
        keyFrom,
      }),
    ).toEqual({ Path: 'C:\\bin', ANTHROPIC_API_KEY: 'for-threadgarden' });
    // Threadgarden's own key still wins (not that one reaches a worker today).
    expect(
      buildSessionEnv({ THREADGARDEN_ANTHROPIC_API_KEY: 'chosen' }, 'own', { keyFrom }),
    ).toEqual({ ANTHROPIC_API_KEY: 'own' });
  });

  // Windows' names are case-insensitive: Claude Code would read this one there.
  it('drops an inherited key whatever the case of its name', () => {
    expect(buildSessionEnv({ Anthropic_Api_Key: 'x', PATH: '/bin' }, null)).toEqual({
      PATH: '/bin',
    });
    expect(
      buildSessionEnv({ threadgarden_anthropic_api_key: 'k' }, null, {
        keyFrom: WINDOWS_API_KEY_VARIABLE,
      }),
    ).toEqual({ ANTHROPIC_API_KEY: 'k' });
  });

  it('keeps the other credentials Claude Code reads, which are chosen on purpose', () => {
    const base = {
      ANTHROPIC_AUTH_TOKEN: 'gateway',
      ANTHROPIC_BASE_URL: 'https://gateway.example',
      CLAUDE_CODE_USE_BEDROCK: '1',
    };
    expect(buildSessionEnv(base, null)).toEqual(base);
  });
});

// ── v1.2 C1: chat titles ──

describe('buildOneShotOptions (title generation)', () => {
  const oneShot: OneShotOptions = {
    prompt: 'Title this conversation',
    systemPrompt: 'Reply with only a title',
    model: 'haiku',
    cwd: '/work/proj',
    env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-x' },
    claudePath: '/home/u/.local/bin/claude',
    signal: new AbortController().signal,
    sessionId: '0b0e8f6a-1111-4222-8333-944455556666',
  };

  it('lets Claude choose its default when the picker has no resolved model', () => {
    const o = buildOneShotOptions({ ...oneShot, model: 'default' }, new AbortController());
    expect(o).not.toHaveProperty('model');
  });

  it('never persists a transcript, loads no settings and allows no tools, for one turn', () => {
    const ac = new AbortController();
    const o = buildOneShotOptions(oneShot, ac);
    // SDK 0.3.314 Options.persistSession: false: nothing saved under ~/.claude/projects.
    expect(o.persistSession).toBe(false);
    // settingSources: [] is the SDK isolation mode (no settings, hooks or CLAUDE.md).
    expect(o.settingSources).toEqual([]);
    // tools: [] disables every built-in tool; strictMcpConfig without mcpServers: no MCP tools.
    expect(o.tools).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o).not.toHaveProperty('mcpServers');
    expect(o).not.toHaveProperty('allowedTools');
    expect(o.maxTurns).toBe(1);
    expect(o.model).toBe('haiku');
    expect(o.systemPrompt).toBe('Reply with only a title');
    expect(o.thinking).toEqual({ type: 'disabled' });
    expect(o.abortController).toBe(ac);
  });

  it('runs under the known session id Threadgarden gave it (so the external poller can leave it out)', () => {
    const o = buildOneShotOptions(oneShot, new AbortController());
    expect(o.sessionId).toBe('0b0e8f6a-1111-4222-8333-944455556666');
    expect(o).not.toHaveProperty('resume');
  });

  it("runs like the user's sessions: same claude, environment (API key included) and folder", () => {
    const o = buildOneShotOptions(oneShot, new AbortController());
    expect(o.pathToClaudeCodeExecutable).toBe('/home/u/.local/bin/claude');
    expect(o.env).toEqual({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-x' });
    expect(o.cwd).toBe('/work/proj');
  });

  it('sets exactly the documented keys and nothing else', () => {
    const o = buildOneShotOptions(oneShot, new AbortController());
    expect(Object.keys(o).sort()).toEqual(
      [
        'abortController',
        'cwd',
        'env',
        'maxTurns',
        'model',
        'pathToClaudeCodeExecutable',
        'persistSession',
        'sessionId',
        'settingSources',
        'strictMcpConfig',
        'systemPrompt',
        'thinking',
        'tools',
      ].sort(),
    );
  });
});

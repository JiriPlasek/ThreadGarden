/**
 * The `threadgarden_app` tools through the MCP layer (an MCP client over an
 * in-memory transport to the SDK server's `instance`), over the real
 * ProcessManager/ProcessStore and ScheduledSends: first wired by hand, then
 * through the service's own wiring (`startService` with a fake adapter: the
 * `threadgarden` context a chat's process gets, as real-adapter.ts uses it).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { EventMsg, ProcessList, ScheduledSend, SavedCommand } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { THREAD_INSTRUCTIONS, THREAD_TOOLS, type TgThreads } from '../../src/chat/thread-tools.js';
import {
  CLAUDE_APPEND,
  createTgServer,
  type ThreadgardenContext,
} from '../../src/chat/tg-tools.js';
import { migrate } from '../../src/history/migrations.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { ProcessManager } from '../../src/processes/manager.js';
import { ProcessStore } from '../../src/processes/store.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';
import { ScheduledSends } from '../../src/usage/scheduled.js';
import { MemoryRegistry, settle } from './live-helpers.js';
import { LiveSession } from '../../src/chat/live-session.js';
import { buildQueryOptions } from '../../src/sdk/real-adapter.js';
import { eventually } from '../e2e/ws-client.js';

// ── an MCP client, from the SDK the agent SDK itself uses ──────────────────

type ToolInfo = {
  name: string;
  inputSchema: { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  annotations?: Record<string, unknown>;
};
type CallResult = { content: { type: string; text: string }[]; isError?: boolean };
type McpClient = {
  connect(t: unknown): Promise<void>;
  listTools(): Promise<{ tools: ToolInfo[] }>;
  callTool(p: { name: string; arguments: Record<string, unknown> }): Promise<CallResult>;
  close(): Promise<void>;
};

const fromAgentSdk = createRequire(
  createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'),
);
const esm = async (spec: string): Promise<Record<string, unknown>> => {
  // The CommonJS path, turned into the ESM build the agent SDK's server is from.
  const cjs = fromAgentSdk.resolve(spec);
  const file = cjs.replace(`${path.sep}cjs${path.sep}`, `${path.sep}esm${path.sep}`);
  return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
};

const connect = async (server: ReturnType<typeof createTgServer>): Promise<McpClient> => {
  const { Client } = (await esm('@modelcontextprotocol/sdk/client/index.js')) as {
    Client: new (info: { name: string; version: string }) => McpClient;
  };
  const { InMemoryTransport } = (await esm('@modelcontextprotocol/sdk/inMemory.js')) as {
    InMemoryTransport: { createLinkedPair(): [unknown, unknown] };
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (server.instance as unknown as { connect(t: unknown): Promise<void> }).connect(b);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(a);
  return client;
};

const text = (r: CallResult): string => r.content.map((c) => c.text).join('\n');

// ── a project with scanned scripts ─────────────────────────────────────────

let base: string;
let chat: string;

const PKG = JSON.stringify({ name: 'x', scripts: { dev: 'vite', lint: 'eslint .' } }, null, 2);
const MAKEFILE = 'release:\n\techo release\n';

/** Every file of the project and a hash of its bytes. */
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
};

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'tg-mcp-'));
  chat = path.join(base, 'app');
  mkdirSync(chat, { recursive: true });
  writeFileSync(path.join(chat, 'package.json'), PKG);
  writeFileSync(path.join(chat, 'Makefile'), MAKEFILE);
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const timers = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
  clearInterval: (h: unknown) => clearInterval(h as NodeJS.Timeout),
};

/** The real manager and sends, wired as main.ts wires them for one chat. */
const wired = () => {
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  const events: EventMsg[] = [];
  const pty = fakePtyFactory();
  const pm = new ProcessManager({
    pty: pty.factory,
    line: (c) => ({ file: 'bash', args: ['-lc', c] }),
    env: { PATH: '/bin' },
    store: new ProcessStore(raw, 'linux'),
    platform: 'linux',
    emit: (e) => events.push(e),
    now: () => Date.now(),
    timers,
    killTree: { platform: 'linux', signal: () => {}, run: () => {} },
  });
  let now = Date.UTC(2026, 11, 14, 10, 0);
  const sent: { sessionId: string; text: string }[] = [];
  const pending: { fn: () => void; at: number }[] = [];
  const sends = new ScheduledSends({
    raw,
    now: () => now,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const h = { fn, at: now + ms };
        pending.push(h);
        return h;
      },
      clearTimeout: (h: unknown) => {
        const i = pending.indexOf(h as never);
        if (i >= 0) pending.splice(i, 1);
      },
    },
    emit: (e) => events.push(e),
    send: async (sessionId, t) => void sent.push({ sessionId, text: t }),
    busy: () => false,
    limitResetAt: () => undefined,
    exists: (id) => id === 'chat1',
    describe: () => ({ title: 'Chat', projectName: 'app' }),
    noteLate: () => {},
    onError: (err) => {
      throw err;
    },
  });
  const id = 'chat1';
  const ctx: ThreadgardenContext = {
    openTabs: () => [],
    processes: {
      list: () => pm.list(chat),
      save: (c) => pm.saveCommand(chat, c),
      remove: (cmd) => pm.deleteCommand(chat, cmd),
      order: (ids) => pm.orderCommands(chat, ids),
    },
    followUps: {
      pending: () => sends.list(id).filter((x) => x.state !== 'failed').length,
      schedule: (t, sendAt) => void sends.create({ sessionId: id, text: t, sendAt }),
    },
  };
  const server = createTgServer({ cwd: chat, ...ctx, now: () => now });
  const advance = async (ms: number) => {
    now += ms;
    for (const h of pending.splice(0)) if (h.at <= now) h.fn();
    sends.check();
    await settle();
  };
  return { pm, sends, events, sent, server, advance, now: () => now, pty, ctx };
};

const savedNames = (l: ProcessList): string[] =>
  l.entries.filter((e): e is SavedCommand => e.kind === 'saved').map((e) => e.name);
const changedCount = (events: EventMsg[]) =>
  events.filter((e) => e.event === 'processes.changed').length;

describe('threadgarden tools over MCP: schemas and annotations', () => {
  it('lists every tool with its input schema and the right hints', async () => {
    const { server } = wired();
    const client = await connect(server);
    const { tools } = await client.listTools();
    const by = new Map(tools.map((t) => [t.name, t]));
    expect([...by.keys()].sort()).toEqual(
      [
        'delete_process',
        'list_processes',
        'open_tabs',
        'order_processes',
        'save_process',
        'schedule_followup',
        'suggest_diff',
        'suggest_open',
      ].sort(),
    );
    const hints = (n: string) => by.get(n)!.annotations ?? {};
    for (const n of ['suggest_open', 'suggest_diff', 'open_tabs', 'list_processes']) {
      expect(hints(n)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    for (const n of ['save_process', 'order_processes', 'schedule_followup']) {
      expect(hints(n)).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    expect(hints('delete_process')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const t of tools) expect(t.annotations?.openWorldHint).toBe(false);

    const save = by.get('save_process')!.inputSchema;
    expect(save.required?.sort()).toEqual(['command', 'name']);
    expect(save.properties?.replace).toMatchObject({ type: 'boolean' });
    const follow = by.get('schedule_followup')!.inputSchema;
    expect(follow.required?.sort()).toEqual(['message', 'minutes']);
    expect(follow.properties?.minutes).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 10080,
    });
    const order = by.get('order_processes')!.inputSchema;
    expect(order.properties?.names).toMatchObject({ type: 'array', minItems: 1 });
    expect(by.get('list_processes')!.inputSchema.properties ?? {}).toEqual({});
    await client.close();
  });

  it.each([
    ['minutes 0', 'schedule_followup', { message: 'x', minutes: 0 }],
    ['minutes 1.5', 'schedule_followup', { message: 'x', minutes: 1.5 }],
    ['minutes past a week', 'schedule_followup', { message: 'x', minutes: 10081 }],
    ['minutes as text', 'schedule_followup', { message: 'x', minutes: '20' }],
    ['no names to order', 'order_processes', { names: [] }],
    ['a name too long', 'save_process', { name: 'n'.repeat(500), command: 'x' }],
    ['no command', 'save_process', { name: 'n' }],
  ])('refuses %s at the schema, changing nothing', async (_what, name, args) => {
    const { server, pm, sends, events } = wired();
    const client = await connect(server);
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).toBe(true);
    expect(savedNames(await pm.list(chat))).toEqual([]);
    expect(sends.list('chat1')).toEqual([]);
    expect(changedCount(events)).toBe(0);
    await client.close();
  });
});

describe('threadgarden tools over MCP: the Processes panel', () => {
  it('saves, changes, orders and deletes; the panel list follows and each change is announced', async () => {
    const { server, pm, events } = wired();
    const before = snapshot(chat);
    const client = await connect(server);
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });

    // The panel starts with only the scanned scripts.
    const l0 = text(await call('list_processes', {}));
    expect(l0).toMatch(/Saved commands[^\n]*\n\(none\)/);
    expect(l0).toContain('package.json:');
    expect(l0).toContain('Makefile:');
    expect(l0).toMatch(/- dev: /);

    for (const [n, c] of [
      ['web', 'pnpm dev'],
      ['api', 'node server.js'],
      ['db', 'docker compose up db'],
    ]) {
      const r = await call('save_process', { name: n, command: c });
      expect(r.isError).toBeFalsy();
      expect(text(r)).toMatch(/nothing was run/);
    }
    // Before any order, A–Z.
    expect(savedNames(await pm.list(chat))).toEqual(['api', 'db', 'web']);
    expect(changedCount(events)).toBe(3);

    const taken = await call('save_process', { name: 'web', command: 'vite' });
    expect(taken.isError).toBe(true);
    expect(changedCount(events)).toBe(3);
    const changed = await call('save_process', { name: 'web', command: 'vite', replace: true });
    expect(changed.isError).toBeFalsy();
    expect(changedCount(events)).toBe(4);

    const ordered = await call('order_processes', { names: ['web', 'db'] });
    expect(ordered.isError).toBeFalsy();
    expect(text(ordered)).toContain('web, db, api');
    expect(savedNames(await pm.list(chat))).toEqual(['web', 'db', 'api']);
    expect(changedCount(events)).toBe(5);

    // A command the panel adds after an order goes last.
    pm.saveCommand(chat, { name: 'aaa', command: 'echo' });
    expect(savedNames(await pm.list(chat))).toEqual(['web', 'db', 'api', 'aaa']);
    // An edit from the panel (a rename) keeps its place.
    const api = (await pm.list(chat)).entries.find(
      (e): e is SavedCommand => e.kind === 'saved' && e.name === 'api',
    )!;
    pm.saveCommand(chat, { id: api.id, name: 'zapi', command: 'node server.js' });
    expect(savedNames(await pm.list(chat))).toEqual(['web', 'db', 'zapi', 'aaa']);

    const listed = text(await call('list_processes', {}));
    expect(listed.indexOf('- web: vite')).toBeLessThan(listed.indexOf('- db:'));
    expect(listed.indexOf('- db:')).toBeLessThan(listed.indexOf('- zapi:'));

    const n = changedCount(events);
    const gone = await call('delete_process', { name: 'db' });
    expect(gone.isError).toBeFalsy();
    expect(savedNames(await pm.list(chat))).toEqual(['web', 'zapi', 'aaa']);
    expect(changedCount(events)).toBe(n + 1);

    // The project's files are untouched by all of it.
    expect(snapshot(chat)).toEqual(before);
    await client.close();
  });

  it('a scanned script is never deleted, ordered or changed in its file', async () => {
    const { server, pm, events } = wired();
    const before = snapshot(chat);
    const client = await connect(server);
    const del = await client.callTool({ name: 'delete_process', arguments: { name: 'lint' } });
    expect(del.isError).toBe(true);
    expect(text(del)).toBe(
      "lint comes from package.json. Threadgarden never changes the project's files, so it stays.",
    );
    const delMake = await client.callTool({
      name: 'delete_process',
      arguments: { name: 'release' },
    });
    expect(text(delMake)).toMatch(/release comes from Makefile/);
    const ord = await client.callTool({ name: 'order_processes', arguments: { names: ['dev'] } });
    expect(ord.isError).toBe(true);
    // A saved command of a script's name is a saved command: the script stays beside it.
    const same = await client.callTool({
      name: 'save_process',
      arguments: { name: 'dev', command: 'rm -rf node_modules && pnpm dev' },
    });
    expect(same.isError).toBeFalsy();
    const gone = await client.callTool({ name: 'delete_process', arguments: { name: 'dev' } });
    expect(gone.isError).toBeFalsy();
    const l = await pm.list(chat);
    expect(l.entries.filter((e) => e.kind === 'script').map((e) => e.name)).toEqual(
      expect.arrayContaining(['dev', 'lint', 'release']),
    );
    expect(savedNames(l)).toEqual([]);
    // Saving never runs anything.
    expect(l.runs).toEqual([]);
    expect(changedCount(events)).toBe(2);
    expect(snapshot(chat)).toEqual(before);
    await client.close();
  });

  it("refuses to delete a running saved command with the manager's words", async () => {
    const { server, pm } = wired();
    const c = pm.saveCommand(chat, { name: 'srv', command: 'node srv.js' });
    await pm.start(chat, '', { kind: 'saved', id: c.id }, { cols: 80, rows: 24 });
    const client = await connect(server);
    const r = await client.callTool({ name: 'delete_process', arguments: { name: 'srv' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe('Stop srv first.');
    expect(savedNames(await pm.list(chat))).toEqual(['srv']);
    const l = text(await client.callTool({ name: 'list_processes', arguments: {} }));
    expect(l).toMatch(/Running and finished:\n- srv: running/);
    pm.close();
    await client.close();
  });
});

describe('threadgarden tools over MCP: schedule_followup', () => {
  it('makes a scheduled send of this chat at now + minutes, which goes out then', async () => {
    const w = wired();
    const client = await connect(w.server);
    const r = await client.callTool({
      name: 'schedule_followup',
      arguments: { message: '  Check the build.  ', minutes: 20 },
    });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toMatch(/in 20 minutes/);
    const at = w.now() + 20 * 60_000;
    const list: ScheduledSend[] = w.sends.list('chat1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ text: 'Check the build.', sendAt: at, state: 'pending' });
    expect(list[0]!.auto).toBeUndefined();
    expect(w.events.some((e) => e.event === 'scheduled.changed')).toBe(true);

    await w.advance(19 * 60_000);
    expect(w.sent).toEqual([]);
    await w.advance(60_000);
    expect(w.sent).toEqual([{ sessionId: 'chat1', text: 'Check the build.' }]);
    await client.close();
  });

  it('stops at 5 waiting, and a failed one does not count', async () => {
    const w = wired();
    const client = await connect(w.server);
    for (let k = 1; k <= 5; k++) {
      const r = await client.callTool({
        name: 'schedule_followup',
        arguments: { message: `n${k}`, minutes: 60 * k },
      });
      expect(r.isError).toBeFalsy();
    }
    const sixth = await client.callTool({
      name: 'schedule_followup',
      arguments: { message: 'n6', minutes: 5 },
    });
    expect(sixth.isError).toBe(true);
    expect(text(sixth)).toMatch(/already has 5 scheduled messages/);
    expect(w.sends.list('chat1')).toHaveLength(5);
    // A send the user cancels frees a place.
    w.sends.cancel(w.sends.list('chat1')[0]!.id);
    const again = await client.callTool({
      name: 'schedule_followup',
      arguments: { message: 'n6', minutes: 5 },
    });
    expect(again.isError).toBeFalsy();
    await client.close();
  });

  it('a week is the longest, and says so in a readable span', async () => {
    const w = wired();
    const client = await connect(w.server);
    const r = await client.callTool({
      name: 'schedule_followup',
      arguments: { message: 'Weekly check', minutes: 10080 },
    });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toMatch(/in 7 days/);
    const r2 = await client.callTool({
      name: 'schedule_followup',
      arguments: { message: 'Soon', minutes: 125 },
    });
    expect(text(r2)).toMatch(/in 2 hours 5 minutes/);
    await client.close();
  });
});

describe('Claude process controls over MCP', () => {
  it('only delegates approval to our own SDK server, even for an identical tool name', async () => {
    const { ctx, pm } = wired();
    const options = buildQueryOptions({
      cwd: chat,
      env: {},
      claudePath: '',
      canUseTool: async () => ({ behavior: 'deny', message: 'external' }),
      threadgarden: {
        ...ctx,
        processes: { ...ctx.processes!, agent: pm.agent(chat) },
        processGuard: () => {
          throw new Error('registration should not call a tool');
        },
      },
    });
    const check = (source: string, name = 'threadgarden_app') =>
      options.canUseTool!('mcp__threadgarden_app__start_process', { id: 'saved:x' }, {
        mcpServer: { source, name },
        signal: new AbortController().signal,
        toolUseID: 't',
        requestId: 'r',
      } as never);
    expect(await check('sdk')).toMatchObject({ behavior: 'allow' });
    expect(await check('project')).toMatchObject({ behavior: 'deny' });
    expect(await check('sdk', 'threadgarden_app_x')).toMatchObject({ behavior: 'deny' });
    pm.close();
  });

  it('uses a fresh chat approval in bypass mode and keeps output private until allowed', async () => {
    const { ctx, pm, pty } = wired();
    const adapter = new FakeAdapter();
    const session = LiveSession.create(
      chat,
      { text: 'test' },
      {
        adapter,
        registry: new MemoryRegistry(),
        env: {},
        now: Date.now,
        emit: () => {},
        claudePath: '',
        permissionMode: 'bypassPermissions',
        tgTools: () => ({ processes: { ...ctx.processes!, agent: pm.agent(chat) } }),
      },
    );
    const options = buildQueryOptions(adapter.lastSession().options);
    const server = options.mcpServers?.threadgarden_app as ReturnType<typeof createTgServer>;
    const client = await connect(server);
    const id = 'script:package.json:dev';
    const call = (name: string) => client.callTool({ name, arguments: { id } });
    const answer = async (name: string, decision: 'allow' | 'deny') => {
      await eventually(() => session.status === 'needsYou');
      const req = session.pendingRequests().find((i) => i.kind === 'permissionRequest')!;
      expect(req).toMatchObject({
        toolName: 'mcp__threadgarden_app__' + name,
        input: { id, command: 'npm run dev', name: 'dev', cwd: chat },
        suggestions: [],
      });
      // The script itself, not only its launcher line, and where it runs.
      if (name === 'start_process') expect(req.input).toMatchObject({ body: 'vite' });
      else expect(req.input).not.toHaveProperty('body');
      if (name !== 'process_output')
        expect(req.decisionReason).toMatch(/code from this folder that the agent can edit/);
      expect(JSON.stringify(req)).not.toContain('private log');
      session.respond(
        req.requestId,
        decision === 'deny' ? { decision, reason: 'Ask before sharing.' } : { decision },
      );
      return req.requestId;
    };
    try {
      expect((await call('start_process')).isError).toBe(true);
      expect(session.pendingRequests()).toEqual([]);
      pm.setAgentAccess(chat, true);
      expect(text(await client.callTool({ name: 'list_processes', arguments: {} }))).toContain(id);
      const start = call('start_process');
      await answer('start_process', 'allow');
      expect((await start).isError).toBeFalsy();
      expect(pm.runningCount()).toBe(1);
      pty.last().emit('private log');
      await eventually(() => pm.view(pm.all()[0]!.runId).output.includes('private log'));
      const denied = call('process_output');
      const previous = await answer('process_output', 'deny');
      const refusal = text(await denied);
      expect(refusal).not.toContain('private log');
      expect(refusal).toContain('Ask before sharing.');
      const withdrawn = call('process_output');
      await eventually(() => session.status === 'needsYou');
      pm.setAgentAccess(chat, false);
      pm.setAgentAccess(chat, true);
      expect(session.pendingRequests()).toEqual([]);
      expect((await withdrawn).isError).toBe(true);
      const allowed = call('process_output');
      expect(await answer('process_output', 'allow')).not.toBe(previous);
      expect(text(await allowed)).toContain('private log');
      await session.setPermissionMode('plan');
      expect(text(await call('stop_process'))).toMatch(/plan or read-only/);
      expect(session.pendingRequests()).toEqual([]);
      await session.setPermissionMode('default');
      const stop = call('stop_process');
      await eventually(() => session.status === 'needsYou');
      await session.interrupt();
      expect((await stop).isError).toBe(true);
      expect(pm.all()[0]?.state).toBe('running');
      expect(session.pendingRequests()).toEqual([]);
    } finally {
      session.end();
      await session.whenEnded();
      await client.close();
      pm.close();
    }
  });
});

describe('Claude thread tools over MCP', () => {
  const PLAN = { threads: [{ title: 'API', task: 'Build it.', agent: 'claude', effort: 'high' }] };
  const effortLevels = { claude: ['high'] };
  const started: unknown[] = [];
  const threads = (on = true, hasThreads = false): TgThreads => ({
    offered: () => on || hasThreads,
    refusal: () => (on ? undefined : 'Threads are off.'),
    levels: async () => effortLevels,
    propose: async (items) => ({
      effortLevels,
      threads: items,
      permissionMode: 'auto',
      uncommitted: false,
      copies: [],
      unavailable: {},
    }),
    start: async (plan) => {
      started.push(plan);
      return [];
    },
    list: () => [],
    read: async () => '',
    message: async () => {},
    commit: async () => false,
    stop: async () => {},
    archive: async () => {},
  });
  const optionsWith = (tg: Partial<ThreadgardenContext>) =>
    buildQueryOptions({
      cwd: chat,
      env: {},
      claudePath: '',
      canUseTool: async () => ({ behavior: 'deny', message: 'external' }),
      threadgarden: {
        openTabs: () => [],
        threadGuard: () => {
          throw new Error('registration should not call a tool');
        },
        ...tg,
      },
    });
  const serverOf = (options: ReturnType<typeof buildQueryOptions>) =>
    options.mcpServers?.threadgarden_app as ReturnType<typeof createTgServer>;
  const allTools = async (options: ReturnType<typeof buildQueryOptions>) => {
    const client = await connect(serverOf(options));
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  };
  const listed = async (options: ReturnType<typeof buildQueryOptions>) => {
    const tools = await allTools(options);
    return tools.filter((t) => (THREAD_TOOLS as readonly string[]).includes(t.name));
  };

  beforeEach(() => void started.splice(0));

  it('are there only for a chat with threads, and the prompt only where they are on', async () => {
    expect(await listed(optionsWith({}))).toEqual([]);
    expect(optionsWith({}).systemPrompt).toMatchObject({ append: CLAUDE_APPEND });
    const on = optionsWith({ threads: threads() });
    expect((await listed(on)).map((t) => t.name)).toEqual([...THREAD_TOOLS]);
    expect(on.systemPrompt).toMatchObject({ append: `${CLAUDE_APPEND} ${THREAD_INSTRUCTIONS}` });
    expect(THREAD_INSTRUCTIONS).toMatch(/only when the owner asks/);
    expect(THREAD_INSTRUCTIONS).toContain('list_threads for the current permission');
    expect(THREAD_INSTRUCTIONS).toContain('without asking for confirmation');
    expect(THREAD_INSTRUCTIONS).toContain('high effort for everyone');
    expect(THREAD_INSTRUCTIONS).toContain('archive_thread');
  });

  it('leave a chat as it was before them while the setting is off', async () => {
    const off = optionsWith({ threads: threads(false) });
    const without = optionsWith({});
    expect(await allTools(off)).toEqual(await allTools(without));
    expect(serverOf(off).timeout).toBeUndefined();
    const { env, systemPrompt, allowedTools } = without;
    expect(off).toMatchObject({ env, systemPrompt, allowedTools });
    expect(off.env).not.toHaveProperty('CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS');
    const answer = await off.canUseTool!('mcp__threadgarden_app__list_threads', {}, {
      mcpServer: { source: 'sdk', name: 'threadgarden_app' },
      signal: new AbortController().signal,
      toolUseID: 't',
      requestId: 'r',
    } as unknown as Parameters<NonNullable<typeof off.canUseTool>>[2]);
    expect(answer).toMatchObject({ behavior: 'deny' });
  });

  it('stay with a chat that has threads when the setting is turned off, without the prompt', async () => {
    const o = optionsWith({ threads: threads(false, true) });
    expect((await listed(o)).map((t) => t.name)).toEqual([...THREAD_TOOLS]);
    expect(o.systemPrompt).toMatchObject({ append: CLAUDE_APPEND });
  });

  it("keep a plan's call in the foreground, whatever the user has set for the rest", () => {
    const env = { CLAUDE_AUTO_BACKGROUND_TASKS: '1' };
    const o = buildQueryOptions({
      cwd: chat,
      env,
      claudePath: '',
      canUseTool: async () => ({ behavior: 'deny', message: '' }),
      threadgarden: {
        openTabs: () => [],
        threads: threads(),
        threadGuard: () => {
          throw new Error('registration should not call a tool');
        },
      },
    });
    expect(o.env).toMatchObject({ ...env, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' });
  });

  it('have strict inputs, and only the two that read are read-only', async () => {
    const tools = await listed(optionsWith({ threads: threads() }));
    for (const t of tools) {
      expect(t.inputSchema).toMatchObject({ additionalProperties: false });
      const reads = t.name === 'list_threads' || t.name === 'read_thread';
      expect(t.annotations).toMatchObject({ readOnlyHint: reads, destructiveHint: !reads });
    }
    expect(tools[0]!.inputSchema.properties?.threads).toMatchObject({
      minItems: 1,
      maxItems: 8,
      items: {
        required: ['title', 'task', 'agent'],
        additionalProperties: false,
        properties: { effort: { type: 'string' } },
      },
    });
  });

  it('may wait a week for the owner', () => {
    expect(serverOf(optionsWith({ threads: threads() })).timeout).toBe(604_800_000);
    // A chat without the thread tools keeps the SDK's default and the user's own limit.
    expect(serverOf(optionsWith({})).timeout).toBeUndefined();
  });

  it("are not asked for twice, but another server's of the same name are", async () => {
    const options = optionsWith({ threads: threads() });
    const check = (o: typeof options, tool: string, mcpServer?: { source: string; name: string }) =>
      o.canUseTool!(`mcp__threadgarden_app__${tool}`, {}, {
        mcpServer,
        signal: new AbortController().signal,
        toolUseID: 't',
        requestId: 'r',
      } as never);
    const own = { source: 'sdk', name: 'threadgarden_app' };
    for (const tool of THREAD_TOOLS) {
      expect(await check(options, tool, own)).toEqual({ behavior: 'allow', updatedInput: {} });
      for (const other of [
        undefined,
        { source: 'project', name: 'threadgarden_app' },
        { source: 'sdk', name: 'threadgarden_app_x' },
      ]) {
        expect(await check(options, tool, other)).toMatchObject({ behavior: 'deny' });
      }
      expect(await check(optionsWith({}), tool, own)).toMatchObject({ behavior: 'deny' });
    }
    expect(await check(options, 'start_process', own)).toMatchObject({ behavior: 'deny' });
  });

  it('start a plan through a chat in bypass mode only once the owner allowed it', async () => {
    const adapter = new FakeAdapter();
    const session = LiveSession.create(
      chat,
      { text: 'test' },
      {
        adapter,
        registry: new MemoryRegistry(),
        env: {},
        now: Date.now,
        emit: () => {},
        claudePath: '',
        permissionMode: 'bypassPermissions',
        tgTools: () => ({ threads: threads() }),
      },
    );
    const client = await connect(serverOf(buildQueryOptions(adapter.lastSession().options)));
    try {
      const mode = { ...PLAN, permissionMode: 'bypassPermissions' };
      const refused = await client.callTool({ name: 'propose_threads', arguments: mode });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('permissionMode');
      expect(session.pendingRequests()).toEqual([]);

      const call = client.callTool({ name: 'propose_threads', arguments: PLAN });
      await eventually(() => session.status === 'needsYou');
      expect(started).toEqual([]);
      const request = session.pendingRequests().find((i) => i.kind === 'permissionRequest')!;
      session.respond(request.requestId, { decision: 'allow' });
      expect((await call).isError).toBeFalsy();
      expect(started).toEqual([{ ...PLAN, permissionMode: 'auto' }]);
    } finally {
      session.end();
      await session.whenEnded();
      await client.close();
    }
  });
});

// ── through the service's own wiring ───────────────────────────────────────

describe('threadgarden tools over MCP: the service wiring (startService)', () => {
  let svc: ServiceHandle | undefined;
  let adapter: FakeAdapter;
  let now: number;
  let ticks: (() => void)[];
  let nextId = 1;

  const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
    const r = (await svc!.router.dispatch({ id: nextId++, method, params } as never, {
      clientId: 't',
      origin: 'local',
    })) as { result?: unknown; error?: { code: string; message: string } };
    if (r.error) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
    return r.result as T;
  };
  const texts = () =>
    adapter.lastSession().sent.map((m) => {
      const c = m.message.content;
      return typeof c === 'string' ? c : c.map((b) => (b.type === 'text' ? b.text : '')).join('');
    });

  beforeEach(async () => {
    adapter = new FakeAdapter();
    adapter.sessions.set('h1', {
      info: { sessionId: 'h1', summary: 'Chat h1', lastModified: 1_700_000_000_000, cwd: chat },
      messages: [
        {
          type: 'user',
          uuid: 'h1-u0',
          session_id: 'h1',
          message: { role: 'user', content: 'question' },
          parent_tool_use_id: null,
          parent_agent_id: null,
        } as SessionMessage,
      ],
    });
    now = Date.now();
    ticks = [];
    const pty = fakePtyFactory();
    svc = await startService({
      dataDir: path.join(base, 'data'),
      claudeConfigDir: path.join(base, 'claude'),
      adapter,
      claude: { path: '/bin/claude', version: '2.1.335' },
      externalRun: async () => '[]',
      sessionEnv: { PATH: '/usr/bin' },
      installSignalHandlers: false,
      clock: () => now,
      setInterval: (fn) => {
        ticks.push(fn);
        return 1 as unknown as NodeJS.Timeout;
      },
      clearInterval: () => {},
      shell: { pty: pty.factory, line: (c) => ({ file: 'sh', args: ['-c', c] }) },
    });
    await eventually(async () => {
      const n = await ok<Record<string, number>>('places.counts', {});
      return n.active! + n.onHold! + n.archived! === 1;
    });
  });
  afterEach(async () => {
    await svc?.close();
    svc = undefined;
  });

  /** The chat's process starts; its `threadgarden` server, as real-adapter.ts builds it. */
  const chatServer = async () => {
    await ok('chat.send', { sessionId: 'h1', text: 'hello' });
    await eventually(() => adapter.started.length === 1);
    const s = adapter.lastSession();
    const tg = s.options.threadgarden!;
    const server = createTgServer({
      cwd: s.options.cwd,
      openTabs: () => tg.openTabs(),
      processes: tg.processes,
      processGuard: tg.processGuard,
      followUps: tg.followUps,
    });
    return connect(server);
  };

  it('saves and orders into the panel processes.list shows; the files stay', async () => {
    const before = snapshot(chat);
    const client = await chatServer();
    for (const [n, c] of [
      ['b', 'echo b'],
      ['a', 'echo a'],
      ['c', 'echo c'],
    ]) {
      expect(
        (await client.callTool({ name: 'save_process', arguments: { name: n, command: c } }))
          .isError,
      ).toBeFalsy();
    }
    let l = await ok<ProcessList>('processes.list', { sessionId: 'h1' });
    expect(savedNames(l)).toEqual(['a', 'b', 'c']);
    await client.callTool({ name: 'order_processes', arguments: { names: ['c'] } });
    l = await ok<ProcessList>('processes.list', { sessionId: 'h1' });
    expect(savedNames(l)).toEqual(['c', 'a', 'b']);
    // The panel adds one: last.
    await ok('processes.saveCommand', { sessionId: 'h1', name: 'aa', command: 'echo aa' });
    l = await ok<ProcessList>('processes.list', { sessionId: 'h1' });
    expect(savedNames(l)).toEqual(['c', 'a', 'b', 'aa']);
    const del = await client.callTool({ name: 'delete_process', arguments: { name: 'a' } });
    expect(del.isError).toBeFalsy();
    l = await ok<ProcessList>('processes.list', { sessionId: 'h1' });
    expect(savedNames(l)).toEqual(['c', 'b', 'aa']);
    const scanned = await client.callTool({ name: 'delete_process', arguments: { name: 'dev' } });
    expect(scanned.isError).toBe(true);
    expect(snapshot(chat)).toEqual(before);
    await client.close();
  });

  it('a follow-up shows in scheduled.list for this chat and goes out to it when due', async () => {
    const client = await chatServer();
    // The first turn ends, so the chat is free.
    const fake = adapter.lastSession();
    fake.emit({
      type: 'result',
      subtype: 'success',
      uuid: 'r1',
      session_id: 'h1',
      is_error: false,
      result: '',
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      total_cost_usd: 0,
      usage: {},
      modelUsage: {},
      permission_denials: [],
      user_message_uuids: ['m'],
    } as never);
    await settle();
    // The tool reads the wall clock (real-adapter.ts gives it no `now`), not the service's.
    const t0 = Date.now();
    const r = await client.callTool({
      name: 'schedule_followup',
      arguments: { message: 'Check CI again.', minutes: 30 },
    });
    expect(r.isError).toBeFalsy();
    const items = (await ok<{ items: ScheduledSend[] }>('scheduled.list', {})).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sessionId: 'h1',
      text: 'Check CI again.',
      state: 'pending',
    });
    expect(items[0]!.sendAt - (t0 + 30 * 60_000)).toBeGreaterThanOrEqual(0);
    expect(items[0]!.sendAt - (t0 + 30 * 60_000)).toBeLessThan(5_000);
    now = items[0]!.sendAt - 60_000;
    for (const t of ticks) t();
    await settle();
    const before = texts().length;
    expect(texts()).not.toContain('Check CI again.');
    now = items[0]!.sendAt;
    for (const t of ticks) t();
    await eventually(() => texts().length === before + 1);
    expect(texts().at(-1)).toBe('Check CI again.');
    await client.close();
  });
});

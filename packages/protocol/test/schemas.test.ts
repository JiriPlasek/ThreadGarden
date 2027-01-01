import { describe, expect, it } from 'vitest';
import {
  ChatItemSchema,
  ChatTaskSchema,
  ChatSummarySchema,
  PlaceSchema,
  ProjectSchema,
  RequestSchema,
  SettingsPatchSchema,
  events,
  methods,
  settingsDefaults,
  SettingsSchema,
  PROTOCOL_VERSION,
  acceptsRemoteProtocol,
  ACCENTS,
  DARK_STYLES,
  LIGHT_STYLES,
  sanitizeFontFamily,
  PairedMachineSchema,
  MachineAddressesSchema,
  MAX_MACHINE_ADDRESSES,
  RELAY_CLOSE,
} from '../src/index.js';

const sampleItems = [
  { kind: 'user', id: 'a', text: 'hi', ts: 1, images: [{ mediaType: 'image/png', data: 'AA==' }] },
  { kind: 'assistantText', id: 'b', markdown: '# x', streaming: false },
  { kind: 'thinking', id: 'c', text: '...' },
  {
    kind: 'toolCall',
    id: 'd',
    toolUseId: 't1',
    name: 'Bash',
    input: { command: 'ls' },
    status: 'running',
    parentToolUseId: null,
  },
  { kind: 'todo', id: 'e', todos: [{ content: 'x', status: 'pending' }] },
  {
    kind: 'permissionRequest',
    id: 'f',
    requestId: 'r',
    toolName: 'Bash',
    input: {},
    suggestions: [],
    state: 'pending',
    variant: 'tool',
  },
  { kind: 'system', id: 'g', level: 'info', text: 'ok' },
  { kind: 'compactBoundary', id: 'h' },
  { kind: 'result', id: 'i', isError: false, durationMs: 5, costUsd: 0.1 },
  { kind: 'unknown', id: 'j', sdkType: 'weird', raw: { a: 1 } },
];

describe('protocol schemas', () => {
  it('exposes the protocol version', () => {
    expect(PROTOCOL_VERSION).toBe(17);
    expect([15, 16, 17, 18, 19].map(acceptsRemoteProtocol)).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
  });

  it('accepts every ChatItem kind', () => {
    for (const item of sampleItems) {
      expect(ChatItemSchema.safeParse(item).success, item.kind).toBe(true);
    }
  });

  it('keeps parentToolUseId on subagent items', () => {
    const item = {
      kind: 'assistantText',
      id: 'b',
      markdown: 'x',
      streaming: false,
      parentToolUseId: 't',
    };
    expect(ChatItemSchema.parse(item)).toEqual(item);
  });

  it('rejects a request without id', () => {
    expect(RequestSchema.safeParse({ method: 'hello', params: {} }).success).toBe(false);
    expect(RequestSchema.safeParse({ id: 1, method: 'hello', params: {} }).success).toBe(true);
  });

  it('hello may name the events a device socket wants, and needs not', () => {
    const base = { protocolVersion: PROTOCOL_VERSION, client: 'phone' };
    expect(methods.hello.params.parse(base)).toEqual(base);
    const wanted = { ...base, events: ['needsYou', 'chatFinished'] };
    expect(methods.hello.params.parse(wanted)).toEqual(wanted);
    // Bounded: a few short names, never a flood.
    expect(methods.hello.params.safeParse({ ...base, events: ['x'.repeat(65)] }).success).toBe(
      false,
    );
    expect(
      methods.hello.params.safeParse({ ...base, events: Array(65).fill('needsYou') }).success,
    ).toBe(false);
  });

  it("parses an unknown future ChatItem kind as invalid (service must map to kind 'unknown' instead)", () => {
    expect(ChatItemSchema.safeParse({ kind: 'holo', id: 'x' }).success).toBe(false);
  });

  it('every method in the table has params and result schemas', () => {
    const expected = [
      'hello',
      'places.counts',
      'folders.complete',
      'folders.create',
      'folders.list',
      'github.pullRequests',
      'github.repos',
      'github.status',
      'projects.cancel',
      'projects.clone',
      'projects.create',
      'projects.createIn',
      'projects.job',
      'projects.origins',
      'power.adopt',
      'power.configure',
      'power.keepAwake',
      'power.list',
      'power.noteMeasurement',
      'power.pairPlug',
      'power.probe',
      'power.reading',
      'power.rename',
      'power.shutdown',
      'power.status',
      'power.turnOn',
      'power.unlock',
      'projects.list',
      'projects.update',
      'sessions.list',
      'sessions.summaries',
      'search.quick',
      'chat.open',
      'chat.older',
      'chat.timeline',
      'chat.timelineDetail',
      'chat.timelineClose',
      'chat.since',
      'chat.create',
      'chat.continue',
      'chat.teamSend',
      'chat.createTeam',
      'chat.teamStatus',
      'chat.teamStop',
      'chat.switchAgent',
      'chat.send',
      'chat.interrupt',
      'chat.withdraw',
      'chat.end',
      'chat.setModel',
      'chat.setPermissionMode',
      'chat.setEffort',
      'chat.respond',
      'chat.fork',
      'chat.regenerateTitle',
      'chat.resumeCheck',
      'chat.commands',
      'chat.models',
      'chat.yap',
      'chat.yapSave',
      'chat.resumeCommand',
      'chat.stopTask',
      'external.stop',
      'files.suggest',
      'meta.update',
      'drafts.get',
      'drafts.set',
      'uiState.get',
      'uiState.set',
      'settings.get',
      'settings.set',
      'auth.setApiKey',
      'work.stopAll',
      'service.shutdown',
      'ui.visibility',
      'ui.error',
      'system.status',
      // v1.1 T2: "Your turn"
      'chat.markSeen',
      // v1.2 B1: buckets
      'chat.setBucket',
      'chat.archiveOlder',
      // v1.3 D: project icons
      'projects.icon',
      // v1.3 B: usage limits and scheduled sends
      'usage.get',
      'scheduled.create',
      'scheduled.list',
      'scheduled.get',
      'scheduled.update',
      'scheduled.cancel',
      'scheduled.sendNow',
      // v1.3 C: analytics
      'analytics.get',
      'analytics.setTopics',
      // v1.4: machines
      'machine.get',
      'machine.rename',
      'machine.stats',
      'machine.history',
      'machine.memoryLimit',
      'machine.setMemoryLimit',
      'pairing.create',
      'devices.list',
      'devices.revoke',
      'pair.proof',
      'pair.claim',
      'machines.list',
      'machines.pair',
      'machines.unlock',
      'machines.update',
      'machines.remove',
      'move.check',
      'move.target',
      'move.exportBegin',
      'move.exportPart',
      'move.abort',
      'move.importPart',
      'move.commit',
      'move.markMoved',
      'update.latest',
      'update.start',
      'update.status',
      'copies.saveLists',
      'copies.saveChat',
      'copies.get',
      'copies.chat',
      'copies.tails',
      'away.queue',
      'away.list',
      'away.cancel',
      'away.retry',
      'mcp.list',
      'mcp.approve',
      'mcp.signIn',
      'mcp.submitCallback',
      'mcp.act',
      'mcp.add',
      'mcp.remove',
      'chat.wake',
      'shell.start',
      'shell.input',
      'shell.resize',
      'shell.stop',
      'shell.get',
      'processes.list',
      'processes.setAgentAccess',
      'processes.detect',
      'processes.all',
      'processes.start',
      'processes.input',
      'processes.resize',
      'processes.stop',
      'processes.restart',
      'processes.dismiss',
      'processes.get',
      'processes.unwatch',
      'processes.saveCommand',
      'processes.deleteCommand',
      'files.list',
      'files.read',
      'files.write',
      'files.changes',
      'files.baseline',
      'files.watch',
      'files.format',
      'files.resolve',
      'files.definition',
      'files.blame',
      'files.rename',
      'files.delete',
      'files.mkdir',
      // Git in a chat (the git capability)
      'git.status',
      'git.stage',
      'git.unstage',
      'git.discard',
      'git.diff',
      'git.applyHunk',
      'git.commit',
      'git.branches',
      'git.checkout',
      'git.createBranch',
      'git.deleteBranch',
      'git.fetch',
      'git.pull',
      'git.push',
      'git.log',
      'git.show',
      'git.stash',
      'git.stashList',
      'git.stashApply',
      'git.stashDrop',
      'git.continue',
      'git.abort',
      'claude.account',
      'claude.signIn',
      'claude.signInCode',
      'claude.signInCancel',
      'claude.signOut',
      'codex.account',
      'codex.catalog',
      'codex.goal',
      'codex.signIn',
      'codex.signInKey',
      'codex.signInStatus',
      'codex.signInCancel',
      'codex.signOut',
      // Coordinator threads (the chat-threads capability)
      'chatThreads.list',
      'chatThreads.effortLevels',
      'chatThreads.setAutoStart',
      'chatThreads.stop',
      'chatThreads.stopAll',
      'chatThreads.reviewed',
      'chatThreads.diff',
      'alerts.setActive',
      'phoneAccess.get',
      'phoneAccess.set',
    ];
    expect(Object.keys(methods).sort()).toEqual([...expected].sort());
    for (const name of expected) {
      const m = methods[name as keyof typeof methods];
      expect(typeof m.params.safeParse, name).toBe('function');
      expect(typeof m.result.safeParse, name).toBe('function');
    }
  });

  it('validates chat.createTeam params', () => {
    const claude = {
      sessionId: '5b0c6f4e-2a1d-4f7e-9a51-3c9d2f1b7a60',
      model: 'opus',
      effort: 'high',
    };
    const codex = {
      sessionId: 'codex-8e1f0a2b-6c3d-4e5f-8a9b-0c1d2e3f4a5b',
      model: 'codex:fast',
      permissionMode: 'bypassPermissions',
    };
    const valid = {
      cwd: '/work/app',
      claude,
      codex,
      lead: 'codex',
      text: 'Check it',
      mode: 'delegate',
      rounds: 2,
      goalTurns: 20,
      claudeRole: 'Plan',
    };
    const p = methods['chat.createTeam'].params;
    expect(p.parse(valid)).toEqual(valid);
    for (const bad of [
      { rounds: 0 },
      { goalTurns: 101 },
      { claudeRole: 'x'.repeat(501) },
      { text: '  ' },
      { lead: 'both' },
      { codex: { ...codex, sessionId: 'not-an-id' } },
    ])
      expect(p.safeParse({ ...valid, ...bad }).success, JSON.stringify(bad).slice(0, 40)).toBe(
        false,
      );
    expect(methods['chat.createTeam'].result.parse({ sessionId: 'x' })).toEqual({ sessionId: 'x' });
  });

  it('defines every event', () => {
    expect(Object.keys(events).sort()).toEqual(
      [
        'chat.items',
        'chat.status',
        'chat.tasks',
        'sessions.changed',
        'projects.changed',
        'external.changed',
        'index.progress',
        'needsYou',
        // v1.1 T2: "Your turn"
        'chatFinished',
        // Queued messages Claude never read, given back
        'messagesReturned',
        // v1.2 B1: buckets
        'chatBackFromHold',
        // v1.3 B: usage limits and scheduled sends
        'usage.changed',
        'scheduled.changed',
        'scheduledSent',
        // v1.4: machines
        'machines.changed',
        'power.changed',
        'update.progress',
        'away.changed',
        'mcp.changed',
        'shell.run',
        'shell.output',
        'process.run',
        'process.output',
        'processes.changed',
        'claude.account',
        'chat.continuation',
        'files.changed',
        'git.changed',
        'machine.stats',
        // Let my phone connect
        'phoneAccess.changed',
      ].sort(),
    );
  });

  it('Settings defaults match spec', () => {
    expect(settingsDefaults.idleReclaimMinutes).toBe(15);
    expect(settingsDefaults.startOnLogin).toBe(false);
    expect(settingsDefaults.notifications).toBe(true);
    expect(settingsDefaults.enterToSend).toBe(true);
    expect(settingsDefaults.externalPolling).toBe(true);
    expect(settingsDefaults.claudePath).toBeNull();
    expect(settingsDefaults.theme).toBe('system');
    expect(SettingsSchema.parse({})).toEqual(settingsDefaults);
  });

  it('ChatTask accepts a full agent row and a minimal unknown-status row', () => {
    const agent = {
      taskId: 'a1',
      toolUseId: 'toolu_1',
      kind: 'agent',
      taskType: 'local_agent',
      subagentType: 'general-purpose',
      description: 'Explore the project',
      status: 'running',
      backgrounded: false,
      parentTaskId: 'a0',
      startedAt: 1,
      endedAt: 2,
      tokens: 10,
      toolUses: 2,
      durationMs: 1000,
      lastTool: 'Read',
      summary: 'Reading files',
      error: 'boom',
      model: 'sonnet',
      prompt: 'Map the project',
      spawnDepth: 2,
      workflowName: 'spec',
    };
    expect(ChatTaskSchema.parse(agent)).toEqual(agent);
    expect(ChatTaskSchema.safeParse({ ...agent, spawnDepth: 'deep' }).success).toBe(false);
    const odd = {
      taskId: 'x',
      kind: 'other',
      description: 'something new',
      status: 'unknown',
      rawStatus: 'hibernating',
      startedAt: 5,
    };
    expect(ChatTaskSchema.parse(odd)).toEqual(odd);
    expect(ChatTaskSchema.safeParse({ ...odd, status: 'hibernating' }).success).toBe(false);
    expect(ChatTaskSchema.safeParse({ ...odd, kind: 'robot' }).success).toBe(false);
  });

  it('chat.tasks events are replayable through chat.since and listed by chat.open', () => {
    const tasks = [
      { taskId: 'b1', kind: 'shell', description: 'npm run dev', status: 'running', startedAt: 1 },
    ];
    const event = { sessionId: 's', seq: 3, tasks };
    expect(events['chat.tasks'].parse(event)).toEqual(event);
    const since = methods['chat.since'].result.parse({ events: [event], seq: 3 });
    expect(since.events[0]).toEqual(event);
    const opened = methods['chat.open'].result.safeParse({
      summary: {
        sessionId: 's',
        title: 't',
        projectId: 'p',
        cwd: '/',
        status: 'idle',
        preview: '',
        lastActivity: 0,
        pinned: false,
        live: true,
        external: null,
      },
      header: {},
      items: [],
      hasMore: false,
      seq: 3,
      tasks,
    });
    expect(opened.success).toBe(true);
    expect(methods['chat.stopTask'].params.parse({ sessionId: 's', taskId: 'b1' })).toEqual({
      sessionId: 's',
      taskId: 'b1',
    });
    expect(methods['chat.stopTask'].result.parse({})).toEqual({});
  });

  // ── v1.1 T2: "Your turn", project order, missing folders ──────────────────

  it('notifyOnFinish defaults to true and is patchable on its own', () => {
    expect(settingsDefaults.notifyOnFinish).toBe(true);
    expect(SettingsPatchSchema.parse({ notifyOnFinish: false })).toEqual({ notifyOnFinish: false });
    expect(SettingsPatchSchema.parse({})).toEqual({});
    expect(SettingsPatchSchema.safeParse({ notifyOnFinish: 'no' }).success).toBe(false);
  });

  it('ChatSummary.unread defaults to false; Project.exists defaults to true', () => {
    const summary = {
      sessionId: 's',
      title: 't',
      projectId: 'p',
      cwd: '/w',
      status: 'idle',
      preview: '',
      lastActivity: 1,
      pinned: false,
      live: true,
      external: null,
    };
    expect(ChatSummarySchema.parse(summary).unread).toBe(false);
    expect(ChatSummarySchema.parse({ ...summary, unread: true }).unread).toBe(true);
    // Ruling R29: a live chat's running background tasks (absent when none).
    expect(ChatSummarySchema.parse(summary)).not.toHaveProperty('runningTasks');
    expect(ChatSummarySchema.parse({ ...summary, runningTasks: 2 }).runningTasks).toBe(2);
    expect(ChatSummarySchema.safeParse({ ...summary, runningTasks: -1 }).success).toBe(false);
    expect(ChatSummarySchema.safeParse({ ...summary, runningTasks: 1.5 }).success).toBe(false);
    const project = {
      projectId: 'p',
      path: '/w',
      displayName: 'w',
      pinned: false,
      hidden: false,
      lastActivity: 1,
      counts: { needsYou: 0, running: 0 },
    };
    expect(ProjectSchema.parse(project).exists).toBe(true);
    expect(ProjectSchema.parse({ ...project, exists: false }).exists).toBe(false);
  });

  it('chat.markSeen takes a session id; chatFinished names the chat', () => {
    expect(methods['chat.markSeen'].params.safeParse({ sessionId: 's' }).success).toBe(true);
    expect(methods['chat.markSeen'].params.safeParse({}).success).toBe(false);
    expect(methods['chat.markSeen'].result.safeParse({}).success).toBe(true);
    const finished = { sessionId: 's', title: 'Fix the build', projectName: 'Threadgarden' };
    expect(events.chatFinished.parse(finished)).toEqual(finished);
    expect(events.chatFinished.safeParse({ sessionId: 's' }).success).toBe(false);
  });

  // ── v1.2 B1: buckets (Active / On hold / Archived) ──────────────────────────

  describe('v1.2 buckets', () => {
    const summary = {
      sessionId: 's',
      title: 't',
      projectId: 'p',
      cwd: '/w',
      status: 'idle',
      preview: '',
      lastActivity: 1,
      pinned: false,
      live: false,
      external: null,
    };

    it('ChatSummary defaults to the active bucket and not back from hold', () => {
      const parsed = ChatSummarySchema.parse(summary);
      expect(parsed.bucket).toBe('active');
      expect(parsed.backFromHold).toBe(false);
      expect(parsed).not.toHaveProperty('holdUntil');
      expect(parsed).not.toHaveProperty('holdNote');
      const held = ChatSummarySchema.parse({
        ...summary,
        bucket: 'onHold',
        holdUntil: 1000,
        holdNote: 'waiting for review',
      });
      expect(held).toMatchObject({
        bucket: 'onHold',
        holdUntil: 1000,
        holdNote: 'waiting for review',
      });
      expect(ChatSummarySchema.parse({ ...summary, backFromHold: true }).backFromHold).toBe(true);
    });

    it('an unknown bucket from a newer service reads as active (forward compatibility)', () => {
      expect(ChatSummarySchema.parse({ ...summary, bucket: 'someday' }).bucket).toBe('active');
    });

    it('places: active, onHold, archived; all stays accepted (alias of active)', () => {
      for (const kind of ['needsYou', 'running', 'all', 'active', 'onHold', 'archived']) {
        expect(PlaceSchema.safeParse({ kind }).success, kind).toBe(true);
      }
      expect(PlaceSchema.parse({ kind: 'project', projectId: 'p' })).toEqual({
        kind: 'project',
        projectId: 'p',
      });
      expect(
        PlaceSchema.parse({ kind: 'project', projectId: 'p', include: ['onHold', 'archived'] }),
      ).toEqual({ kind: 'project', projectId: 'p', include: ['onHold', 'archived'] });
      expect(
        PlaceSchema.safeParse({ kind: 'project', projectId: 'p', include: ['active'] }).success,
      ).toBe(false);
    });

    it('places.counts reports every bucket (all = active for older UIs)', () => {
      const r = methods['places.counts'].result;
      const counts = { needsYou: 1, running: 2, all: 3, active: 3, onHold: 4, archived: 5 };
      expect(r.parse(counts)).toEqual(counts);
      expect(r.safeParse({ needsYou: 1, running: 2, all: 3 }).success).toBe(false);
    });

    it('chat.setBucket: bulk ids, a bucket, an optional until and a short note', () => {
      const p = methods['chat.setBucket'].params;
      const archive = { sessionIds: ['stopped'], bucket: 'archived', stoppedThreadsOnly: true };
      expect(p.parse(archive)).toEqual(archive);
      expect(p.safeParse({ sessionIds: ['a', 'b'], bucket: 'archived' }).success).toBe(true);
      expect(
        p.safeParse({ sessionIds: ['a'], bucket: 'onHold', holdUntil: 5, holdNote: 'Petr' })
          .success,
      ).toBe(true);
      expect(p.safeParse({ sessionIds: ['a'], bucket: 'later' }).success).toBe(false);
      expect(
        p.safeParse({ sessionIds: ['a'], bucket: 'onHold', holdNote: 'x'.repeat(201) }).success,
      ).toBe(false);
      expect(
        p.safeParse({ sessionIds: ['a'], bucket: 'onHold', holdNote: 'x'.repeat(200) }).success,
      ).toBe(true);
      const result = { updated: 1, skipped: [{ sessionId: 'b', reason: 'LIVE' }] };
      expect(methods['chat.setBucket'].result.parse(result)).toEqual(result);
    });

    it('chat.archiveOlder takes a day count and an optional project', () => {
      const p = methods['chat.archiveOlder'].params;
      expect(p.safeParse({ olderThanDays: 30 }).success).toBe(true);
      expect(p.safeParse({ olderThanDays: 30, projectId: 'p' }).success).toBe(true);
      expect(p.safeParse({}).success).toBe(false);
      expect(p.safeParse({ olderThanDays: -1 }).success).toBe(false);
      // A dry run counts what would be archived (for the confirmation).
      expect(p.safeParse({ olderThanDays: 30, dryRun: true }).success).toBe(true);
      expect(methods['chat.archiveOlder'].result.parse({ archived: 3 })).toEqual({ archived: 3 });
    });

    it('search.quick flags archived matches; chatBackFromHold names the chat', () => {
      const hit = { sessionId: 's', title: 't', projectName: 'p', score: 1 };
      const r = methods['search.quick'].result;
      expect(r.parse({ items: [hit] }).items[0]).not.toHaveProperty('archived');
      expect(r.parse({ items: [{ ...hit, archived: true }] }).items[0]?.archived).toBe(true);
      const back = { sessionId: 's', title: 'Fix the build', projectName: 'Threadgarden' };
      expect(events.chatBackFromHold.parse(back)).toEqual(back);
      expect(events.chatBackFromHold.safeParse({ sessionId: 's' }).success).toBe(false);
    });
  });

  // ── v1.2 C1: chat titles ──────────────────────────────────────────────────

  describe('v1.2 chat titles', () => {
    it('autoTitles defaults to true, also for settings stored before it existed', () => {
      expect(settingsDefaults.autoTitles).toBe(true);
      expect(SettingsSchema.parse({ notifications: false }).autoTitles).toBe(true);
    });

    it('autoTitles is patchable on its own and must be a boolean', () => {
      expect(SettingsPatchSchema.parse({ autoTitles: false })).toEqual({ autoTitles: false });
      expect(methods['settings.set'].params.parse({ autoTitles: false })).toEqual({
        autoTitles: false,
      });
      expect(SettingsPatchSchema.safeParse({ autoTitles: 'yes' }).success).toBe(false);
    });
  });

  it('nudgeIdleAgents is off by default, also for settings stored before it existed', () => {
    expect(settingsDefaults.nudgeIdleAgents).toBe(false);
    expect(SettingsSchema.parse({ notifications: false }).nudgeIdleAgents).toBe(false);
    expect(SettingsPatchSchema.parse({ nudgeIdleAgents: true })).toEqual({ nudgeIdleAgents: true });
  });

  it('promptSuggestions is off by default, also for settings stored before it existed', () => {
    expect(settingsDefaults.promptSuggestions).toBe(false);
    expect(SettingsSchema.parse({ notifications: false }).promptSuggestions).toBe(false);
    expect(SettingsPatchSchema.parse({ promptSuggestions: true })).toEqual({
      promptSuggestions: true,
    });
    expect(SettingsPatchSchema.safeParse({ promptSuggestions: 'yes' }).success).toBe(false);
  });

  it('autoResume is on by default, also for settings stored before it existed', () => {
    expect(settingsDefaults.autoResume).toBe(true);
    expect(SettingsSchema.parse({ notifications: false }).autoResume).toBe(true);
    expect(SettingsPatchSchema.parse({ autoResume: false })).toEqual({ autoResume: false });
    expect(SettingsPatchSchema.parse({})).toEqual({});
  });

  // ── v1.3 E: appearance ────────────────────────────────────────────────────

  describe('v1.3 appearance settings', () => {
    it("default to today's look, also for settings stored before they existed", () => {
      expect(settingsDefaults).toMatchObject({
        accent: 'graphite',
        darkStyle: 'default',
        lightStyle: 'default',
        uiFont: 'inter',
        codeFont: null,
      });
      expect(SettingsSchema.parse({ theme: 'dark' })).toMatchObject({
        theme: 'dark',
        accent: 'graphite',
        codeFont: null,
      });
    });

    it("offers seven accents, graphite (today's look) first", () => {
      expect(ACCENTS).toEqual(['graphite', 'blue', 'teal', 'green', 'violet', 'rose', 'amber']);
    });

    it('offers the built-in styles first, then the named themes', () => {
      expect(DARK_STYLES).toEqual([
        'default',
        'dim',
        'midnight',
        'github-dark',
        'one-dark',
        'dracula',
        'nord',
        'tokyo-night',
        'catppuccin-mocha',
        'gruvbox-dark',
        'synthwave',
        'cyberpunk',
        'retro-terminal',
        'forest',
        'ocean',
        'autumn',
      ]);
      expect(LIGHT_STYLES).toEqual([
        'default',
        'warm',
        'github-light',
        'solarized-light',
        'catppuccin-latte',
        'desert',
        'sakura',
        'matcha',
        'lavender',
        'peach',
      ]);
    });

    it('patches and reads a named theme, each in its own list', () => {
      expect(
        SettingsPatchSchema.parse({ darkStyle: 'dracula', lightStyle: 'solarized-light' }),
      ).toEqual({
        darkStyle: 'dracula',
        lightStyle: 'solarized-light',
      });
      expect(
        SettingsSchema.parse({ darkStyle: 'nord', lightStyle: 'catppuccin-latte' }),
      ).toMatchObject({
        darkStyle: 'nord',
        lightStyle: 'catppuccin-latte',
      });
      // A light theme is not a dark style, nor the other way round.
      expect(SettingsPatchSchema.safeParse({ darkStyle: 'github-light' }).success).toBe(false);
      expect(SettingsPatchSchema.safeParse({ lightStyle: 'one-dark' }).success).toBe(false);
      expect(
        SettingsPatchSchema.parse({ darkStyle: 'retro-terminal', lightStyle: 'sakura' }),
      ).toEqual({ darkStyle: 'retro-terminal', lightStyle: 'sakura' });
      expect(SettingsPatchSchema.safeParse({ darkStyle: 'matcha' }).success).toBe(false);
      expect(SettingsPatchSchema.safeParse({ lightStyle: 'synthwave' }).success).toBe(false);
    });

    it('reads a theme from a newer Threadgarden as the default style', () => {
      expect(
        SettingsSchema.parse({ darkStyle: 'vaporwave', lightStyle: 'rose-pine-dawn' }),
      ).toMatchObject({
        darkStyle: 'default',
        lightStyle: 'default',
      });
    });

    it('reads an unknown stored value as its default instead of failing the whole object', () => {
      const parsed = SettingsSchema.parse({
        notifications: false,
        accent: 'chartreuse',
        darkStyle: 42,
        lightStyle: null,
        uiFont: 'comic',
        codeFont: { evil: true },
      });
      expect(parsed).toMatchObject({
        notifications: false,
        accent: 'graphite',
        darkStyle: 'default',
        lightStyle: 'default',
        uiFont: 'inter',
        codeFont: null,
      });
    });

    it('patches strictly: unknown choices are rejected', () => {
      expect(SettingsPatchSchema.parse({ accent: 'teal', darkStyle: 'midnight' })).toEqual({
        accent: 'teal',
        darkStyle: 'midnight',
      });
      expect(SettingsPatchSchema.safeParse({ accent: 'chartreuse' }).success).toBe(false);
      expect(SettingsPatchSchema.safeParse({ lightStyle: 'dim' }).success).toBe(false);
      expect(SettingsPatchSchema.safeParse({ uiFont: 'comic' }).success).toBe(false);
      expect(SettingsPatchSchema.safeParse({ codeFont: 'x'.repeat(300) }).success).toBe(false);
    });

    it('sanitises the code font when patched and when read', () => {
      expect(SettingsPatchSchema.parse({ codeFont: ' JetBrains   Mono ' })).toEqual({
        codeFont: 'JetBrains Mono',
      });
      expect(SettingsPatchSchema.parse({ codeFont: '   ' })).toEqual({ codeFont: null });
      expect(SettingsPatchSchema.parse({ codeFont: null })).toEqual({ codeFont: null });
      expect(SettingsSchema.parse({ codeFont: 'a;}body{x' }).codeFont).toBe('a body x');
    });
  });

  describe('sanitizeFontFamily', () => {
    it('keeps font names and a comma-separated list of them', () => {
      expect(sanitizeFontFamily('Fira Code')).toBe('Fira Code');
      expect(sanitizeFontFamily('Cascadia Code PL,Consolas')).toBe('Cascadia Code PL, Consolas');
      expect(sanitizeFontFamily('Iosevka_Term-SS04 1.5')).toBe('Iosevka_Term-SS04 1.5');
      expect(sanitizeFontFamily('ＭＳ ゴシック')).toBe('ＭＳ ゴシック');
    });

    it('strips everything that could leave a quoted CSS family name', () => {
      expect(sanitizeFontFamily('"Fira Code"')).toBe('Fira Code');
      expect(sanitizeFontFamily("x'); background: url(//evil)")).toBe('x background url evil');
      expect(sanitizeFontFamily('a\\"; }</style><script>')).toBe('a style script');
      expect(sanitizeFontFamily('mono /* */ var(--x)')).toBe('mono var --x');
      expect(sanitizeFontFamily('a\nb\u0000c')).toBe('a b c');
    });

    it('returns null for nothing usable; keeps at most four names of 64 characters', () => {
      expect(sanitizeFontFamily('')).toBeNull();
      expect(sanitizeFontFamily(' ,;{} , ')).toBeNull();
      expect(sanitizeFontFamily('a, b, c, d, e')).toBe('a, b, c, d');
      expect(sanitizeFontFamily('x'.repeat(100))).toBe('x'.repeat(64));
    });
  });

  // ── v1.3 D: project icons ─────────────────────────────────────────────────

  describe('v1.3 project icons', () => {
    it('projects.icon takes a project id and answers a data URL or null', () => {
      const m = methods['projects.icon'];
      expect(m.params.parse({ projectId: '/work/a' })).toEqual({ projectId: '/work/a' });
      expect(m.params.safeParse({}).success).toBe(false);
      const url = 'data:image/png;base64,AA==';
      expect(m.result.parse({ dataUrl: url })).toEqual({ dataUrl: url });
      expect(m.result.parse({ dataUrl: null })).toEqual({ dataUrl: null });
      expect(m.result.safeParse({}).success).toBe(false);
    });

    it('search.quick hits may name their project id (optional for older services)', () => {
      const hit = { sessionId: 's', title: 't', projectName: 'p', score: 1 };
      const r = methods['search.quick'].result;
      expect(r.parse({ items: [hit] }).items[0]).not.toHaveProperty('projectId');
      expect(r.parse({ items: [{ ...hit, projectId: '/work/p' }] }).items[0]?.projectId).toBe(
        '/work/p',
      );
    });
  });

  // ── v1.3 C: analytics ─────────────────────────────────────────────────────

  describe('v1.3 analytics', () => {
    const sample = {
      range: '7d',
      from: '2026-10-25',
      to: '2026-10-31',
      bucket: 'day',
      kpis: {
        chats: 2,
        messages: 9,
        outputTokens: 1200,
        tokens: 1215,
        estimatedCostUsd: 0.0181,
        unpricedModels: ['unknown'],
        activeDays: 1,
        busiestProject: { projectId: '/w/a', name: 'a', messages: 9 },
      },
      activity: [{ day: '2026-10-31', messages: 9, chatsStarted: 2 }],
      tokens: {
        models: ['claude-sonnet-4-6', 'unknown'],
        days: [{ day: '2026-10-31', values: [1200, 0] }],
        costDays: [{ day: '2026-10-31', values: [0.0181, 0] }],
        totals: [
          {
            model: 'claude-sonnet-4-6',
            input: 5,
            output: 1200,
            cacheRead: 9,
            cacheCreation: 1,
            costUsd: 0.0181,
          },
          { model: 'unknown', input: 0, output: 0, cacheRead: 0, cacheCreation: 0, costUsd: null },
        ],
      },
      projects: [{ projectId: '/w/a', name: 'a', messages: 9, chats: 2 }],
      tools: [{ name: 'Read', calls: 3 }],
      agents: [{ type: 'Explore', calls: 1 }],
      heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
      topics: [{ word: 'indexer', chats: 2 }],
      pending: 0,
    };

    it('analytics.get takes a range and an optional project', () => {
      const p = methods['analytics.get'].params;
      expect(p.parse({ range: '30d' })).toEqual({ range: '30d' });
      expect(p.parse({ range: 'all', projectId: '/w/a' }).projectId).toBe('/w/a');
      expect(p.parse({ range: '7d', detailed: true }).detailed).toBe(true);
      expect(p.safeParse({ range: '7d', detailed: 'yes' }).success).toBe(false);
      expect(p.safeParse({ range: '14d' }).success).toBe(false);
      expect(p.safeParse({}).success).toBe(false);
    });

    it('analytics.get results carry every series; a range without a busiest project is valid', () => {
      const r = methods['analytics.get'].result;
      expect(r.parse(sample)).toEqual(sample);
      const empty = { ...sample, kpis: { ...sample.kpis, busiestProject: null } };
      expect(r.safeParse(empty).success).toBe(true);
      expect(r.safeParse({ ...sample, bucket: 'month' }).success).toBe(false);
      expect(r.safeParse({ ...sample, pending: -1 }).success).toBe(false);
    });

    it('accepts optional cross-machine analytics and validates counts and runtime names', () => {
      const { result } = methods['analytics.get'];
      const usage = { messages: 9, tokens: 1215, outputTokens: 1200, costUsd: null };
      const chat = {
        ...usage,
        sessionId: 's',
        title: 'Update the indexer',
        projectId: '/w/a',
        projectName: 'a',
        runtime: 'codex',
        userMessages: 3,
        assistantMessages: 6,
        toolCalls: 3,
        topTool: { name: 'Read', calls: 3 },
        activeDays: 1,
        lastAt: null,
      };
      const details = {
        activeDays: ['2026-10-31'],
        runtimes: [{ ...usage, chats: 1, runtime: 'codex' }],
        projects: [{ ...usage, chats: 1, projectId: '/w/a', name: 'a' }],
        chats: [chat],
        chatsTruncated: false,
        modelDays: [{ day: '2026-10-31', model: 'unknown', output: 1200, costUsd: null }],
        tools: sample.tools,
        agents: [],
        topics: sample.topics,
        titles: 1,
        truncated: false,
      };
      expect(result.parse(sample)).not.toHaveProperty('details');
      expect(result.parse({ ...sample, details }).details).toEqual(details);
      for (const patch of [{ runtime: 'other' }, { userMessages: -1 }, { costUsd: -2 }])
        expect(
          result.safeParse({ ...sample, details: { ...details, chats: [{ ...chat, ...patch }] } })
            .success,
        ).toBe(false);
    });

    it('analytics.get costs are dollars, never negative, null for an unpriced model', () => {
      const r = methods['analytics.get'].result;
      const negative = { ...sample, kpis: { ...sample.kpis, estimatedCostUsd: -1 } };
      expect(r.safeParse(negative).success).toBe(false);
      const unpricedOther = {
        ...sample,
        tokens: { ...sample.tokens, costDays: [{ day: '2026-10-31', values: [0.0181, null] }] },
      };
      expect(r.parse(unpricedOther).tokens.costDays?.[0]?.values).toEqual([0.0181, null]);
    });

    it('analytics.get may carry the chats by topic; a reason unknown here reads as a failure', () => {
      const r = methods['analytics.get'].result;
      const byTopic = {
        enabled: true,
        working: false,
        sorted: 1,
        total: 2,
        paused: { reason: 'limit', until: 5 },
        rows: [
          { topic: 'bug', name: 'Bug fixes', chats: 1, tokens: 9, costUsd: 0.1 },
          { topic: null, name: '', chats: 1, tokens: 3, costUsd: null },
        ],
        waiting: 1,
        codex: 0,
      };
      expect(r.parse({ ...sample, byTopic }).byTopic).toEqual(byTopic);
      const newer = { ...byTopic, paused: { reason: 'eclipse' } };
      expect(r.parse({ ...sample, byTopic: newer }).byTopic?.paused?.reason).toBe('failed');
      expect(methods['analytics.setTopics'].params.safeParse({}).success).toBe(false);
    });

    it('analytics.get from an older service (no tokens or cost fields) still parses', () => {
      const r = methods['analytics.get'].result;
      // A service older than 0.11.0: none of the token-total or cost fields.
      const older = structuredClone(sample) as unknown as {
        kpis: Record<string, unknown>;
        tokens: { costDays?: unknown; totals: Record<string, unknown>[] };
      };
      for (const key of ['tokens', 'estimatedCostUsd', 'unpricedModels']) delete older.kpis[key];
      delete older.tokens.costDays;
      for (const t of older.tokens.totals) delete t.costUsd;
      expect(r.safeParse(older).success).toBe(true);
    });
  });

  // ── v1.4: pairing ─────────────────────────────────────────────────────────

  describe('v1.4 pairing', () => {
    it('pair.proof takes only a 64-hex-character nonce, never a code', () => {
      const p = methods['pair.proof'].params;
      expect(p.safeParse({ nonce: 'a'.repeat(64) }).success).toBe(true);
      expect(p.safeParse({ nonce: 'A'.repeat(64) }).success).toBe(false);
      expect(p.safeParse({ nonce: 'a'.repeat(63) }).success).toBe(false);
      expect(p.parse({ nonce: 'a'.repeat(64), code: 'AAAA-AAAA-AAAA' })).toEqual({
        nonce: 'a'.repeat(64),
      });
    });

    it('pair.claim trims the device name and caps it at 60 characters', () => {
      const p = methods['pair.claim'].params;
      expect(p.parse({ code: 'AAAA-AAAA-AAAA', deviceName: '  Den ' }).deviceName).toBe('Den');
      expect(p.safeParse({ code: 'x', deviceName: '   ' }).success).toBe(false);
      expect(p.safeParse({ code: 'x', deviceName: 'x'.repeat(60) }).success).toBe(true);
      expect(p.safeParse({ code: 'x', deviceName: 'x'.repeat(61) }).success).toBe(false);
    });
  });

  describe('v1.4 paired machines', () => {
    it('machines.pair takes an address and an optional port, never a URL', () => {
      const p = methods['machines.pair'].params;
      const ok = { address: ' ubuntu-pc.local ', code: 'AAAA-AAAA-AAAA', deviceName: 'Den' };
      expect(p.parse(ok)).toEqual({ ...ok, address: 'ubuntu-pc.local' });
      expect(p.safeParse({ ...ok, address: '192.168.1.20', port: 47380 }).success).toBe(true);
      expect(p.safeParse({ ...ok, address: 'fe80::1' }).success).toBe(true);
      for (const address of ['', 'a/b', 'host?x=1', 'user@host', 'a b', 'h#x', 'x'.repeat(254)]) {
        expect(p.safeParse({ ...ok, address }).success, address).toBe(false);
      }
      for (const port of [0, 65536, 1.5]) {
        expect(p.safeParse({ ...ok, port }).success, String(port)).toBe(false);
      }
    });

    it('machines.unlock takes a 64-hex-character token only', () => {
      const p = methods['machines.unlock'].params;
      expect(p.safeParse({ machineId: 'm', token: 'a'.repeat(64) }).success).toBe(true);
      expect(p.safeParse({ machineId: 'm', token: 'a'.repeat(63) }).success).toBe(false);
      expect(p.safeParse({ machineId: 'm', token: `${'a'.repeat(62)}, ` }).success).toBe(false);
    });

    it('a paired machine never carries its certificate or token', () => {
      const m = {
        id: 'm',
        name: 'Ubuntu PC',
        address: '192.168.1.20',
        port: 47380,
        fingerprint: 'AB:CD',
        addedAt: 1,
        unlocked: true,
      };
      expect(PairedMachineSchema.parse({ ...m, certPem: 'x', token: 'y' })).toEqual(m);
      expect(events['machines.changed'].parse([m])).toEqual([m]);
    });

    it('machines.remove answers whether the machine revoked this device', () => {
      const r = methods['machines.remove'].result;
      expect(r.parse({ revoked: true })).toEqual({ revoked: true });
      expect(r.safeParse({}).success).toBe(false);
    });

    it('names the relay close codes', () => {
      expect(RELAY_CLOSE).toEqual({
        locked: 4404,
        mismatch: 4409,
        refused: 4403,
        unreachable: 4502,
      });
    });
  });

  describe('machine addresses', () => {
    const base = {
      id: 'm1',
      name: 'wobble',
      address: '192.0.2.10',
      port: 4000,
      fingerprint: 'ab',
      addedAt: 1,
      unlocked: false,
    };

    it('accepts one to four distinct addresses', () => {
      expect(MAX_MACHINE_ADDRESSES).toBe(4);
      expect(MachineAddressesSchema.safeParse(['192.0.2.10', '100.64.0.7']).success).toBe(true);
    });

    it('rejects none, too many, and repeats', () => {
      expect(MachineAddressesSchema.safeParse([]).success).toBe(false);
      expect(
        MachineAddressesSchema.safeParse(['a.local', 'b.local', 'c.local', 'd.local', 'e.local'])
          .success,
      ).toBe(false);
      const r = MachineAddressesSchema.safeParse(['Desk.local', 'desk.local']);
      expect(r.success).toBe(false);
      expect(r.error?.issues[0]?.message).toBe('Each address only once.');
    });

    it('carries addresses on a paired machine, optionally', () => {
      const list = ['192.0.2.10', '100.64.0.7'];
      expect(PairedMachineSchema.parse({ ...base, addresses: list }).addresses).toEqual(list);
      expect(PairedMachineSchema.parse(base).addresses).toBeUndefined();
    });

    it('takes addresses in machines.update', () => {
      const p = methods['machines.update'].params;
      expect(p.safeParse({ machineId: 'm1', addresses: ['192.0.2.10'] }).success).toBe(true);
      expect(p.safeParse({ machineId: 'm1', addresses: [] }).success).toBe(false);
    });
  });
});

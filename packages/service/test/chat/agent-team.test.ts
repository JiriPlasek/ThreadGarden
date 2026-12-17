import { describe, expect, it, vi } from 'vitest';
import { methods, TEAM_HANDOFF_MAX, type Params } from '@threadgarden/protocol';
import { AgentTeams } from '../../src/chat/agent-team.js';

const claude = '10000000-0000-4000-8000-000000000001';
const codex = 'codex-10000000-0000-4000-8000-000000000002';
const request: Params<'chat.teamSend'> = {
  sessionId: claude,
  mode: 'both',
  text: 'Write tests',
  rounds: 2,
};
function setup() {
  const turns: {
    id: string;
    text: string;
    finish: (text: string) => void;
    fail: (error: Error) => void;
  }[] = [];
  const interrupt = vi.fn(async () => {
    turns.at(-1)?.finish('');
  });
  const deps = {
    cwd: () => process.cwd(),
    returnMessages: vi.fn(),
    pair: (id: string) => ({ activeId: claude, peerId: id === claude ? codex : claude }),
    busy: vi.fn<(id: string) => boolean>(() => false),
    existingTurn: vi.fn<(id: string) => (() => boolean) | undefined>(),
    interrupt,
    start: vi.fn(async (id: string, text: string) => ({
      reply: new Promise<string>((finish, fail) => {
        turns.push({ id, text, finish, fail });
      }),
    })),
  };
  const team = new AgentTeams(deps);
  const done = () =>
    vi.waitFor(() => expect(team.status(claude).running).toBe(false), { interval: 1 });
  const count = (n: number) => vi.waitFor(() => expect(turns).toHaveLength(n), { interval: 1 });
  return { team, turns, deps, done, count };
}
describe('agent team', () => {
  const goal = { ...request, mode: 'goal', text: '/goal Fix the bug', rounds: 1 } as const;
  it('alternates beyond ten rounds and requires consecutive independent confirmations', async () => {
    const { team, turns, done, count } = setup();
    await team.send({ ...goal, goalTurns: 30 });
    for (let i = 0; i < 20; i++) {
      await count(i + 1);
      expect(turns[i]?.id).toBe(i % 2 ? codex : claude);
      turns[i]?.finish(i === 0 ? '@complete' : `@progress fixed case ${i}`);
    }
    await count(21);
    expect(team.status(claude)).toMatchObject({ round: 11, goal: 'working' });
    turns[20]?.finish('@complete');
    await count(22);
    expect(team.status(codex).goal).toBe('verifying');
    expect(turns[21]?.text).toContain('Fix the bug');
    turns[21]?.finish('@complete');
    await done();
    expect(team.status(claude)).toEqual({ running: false, goal: 'complete' });
  });
  it.each([
    ['@blocked need input', /blocked/],
    ['ordinary reply', /did not report/],
    ['@progress FIXED   one', /stalled/],
  ] as const)('ends a goal on %s', async (reply, reason) => {
    const { team, turns, done, count } = setup();
    await team.send(goal);
    turns[0]?.finish('@progress fixed one');
    await count(2);
    turns[1]?.finish(reply);
    await done();
    expect(team.status(codex).error).toMatch(reason);
  });
  it('counts both agents toward the budget and clears the outcome on retry', async () => {
    const { team, turns, done, count } = setup();
    await team.send({ ...goal, goalTurns: 2 });
    turns[0]?.finish('@progress implemented');
    await count(2);
    turns[1]?.finish('@complete');
    await done();
    expect(team.status(claude).error).toMatch(/budget/);
    await team.send(goal);
    await team.stop({ sessionId: codex });
    await done();
    expect(team.status(claude)).toEqual({ running: false, goal: 'stopped' });
    expect(turns).toHaveLength(3);
  });
  it('stops a goal without a budget after the default 20 turns', async () => {
    const { team, turns, done, count } = setup();
    await team.send(goal);
    for (let i = 0; i < 20; i++) {
      await count(i + 1);
      turns[i]?.finish(`@progress step ${i}`);
    }
    await done();
    expect(turns).toHaveLength(20);
    expect(team.status(claude)).toEqual({
      running: false,
      error: 'Goal turn budget reached before both agents confirmed completion.',
    });
  });
  it('runs a follow-up queued during a goal after it completes, without goal state', async () => {
    const { team, turns, deps, done, count } = setup();
    await team.send(goal);
    await team.send({ ...request, mode: 'mentions', text: 'Then update the docs' });
    expect(team.status(codex)).toMatchObject({
      goal: 'working',
      queued: [{ text: 'Then update the docs' }],
    });
    turns[0]?.finish('@complete');
    await count(2);
    expect(team.status(claude).goal).toBe('verifying');
    turns[1]?.finish('@complete');
    await count(3);
    expect(turns[2]?.id).toBe(claude);
    expect(turns[2]?.text).toContain('Then update the docs');
    expect(turns[2]?.text).not.toContain('Shared /goal');
    const status = team.status(claude);
    expect(status.running).toBe(true);
    expect(status.goal).toBeUndefined();
    expect(status.queued).toBeUndefined();
    turns[2]?.finish('done');
    await done();
    expect(turns).toHaveLength(3);
    expect(team.status(claude)).toEqual({ running: false });
    expect(deps.returnMessages).not.toHaveBeenCalled();
  });
  it.each([
    ['stopped', { running: false, goal: 'stopped' }],
    ['blocked', { running: false, error: expect.stringMatching(/blocked/) }],
    ['out of budget', { running: false, error: expect.stringMatching(/budget/) }],
  ])('returns a message queued behind a goal that is %s', async (reason, outcome) => {
    const { team, turns, deps, done, count } = setup();
    await team.send({ ...goal, goalTurns: 2 });
    await team.send({ ...request, text: 'next' });
    if (reason === 'stopped') await team.stop({ sessionId: codex });
    else if (reason === 'blocked') turns[0]?.finish('@blocked need input');
    else {
      turns[0]?.finish('@progress implemented');
      await count(2);
      turns[1]?.finish('@progress tested');
    }
    await done();
    expect(turns).toHaveLength(reason === 'out of budget' ? 2 : 1);
    expect(team.status(claude)).toEqual(outcome);
    expect(deps.returnMessages).toHaveBeenCalledWith(claude, [{ text: 'next' }]);
  });
  const split = '@split {"claude":["src/a.ts"],"codex":["test/a.ts"]}';
  it('waits for an existing solo turn before starting a new team', async () => {
    const { team, turns, deps, count, done } = setup();
    let working = true;
    deps.busy.mockImplementation((id) => id === codex && working);
    deps.existingTurn.mockReturnValue(() => !working);
    await team.send({ ...request, mode: 'delegate' });
    expect(team.status(claude).queued).toMatchObject([{ text: request.text }]);
    expect(turns).toHaveLength(0);
    working = false;
    await count(1);
    expect(turns[0]!.id).toBe(claude);
    turns[0]!.finish('done');
    await done();
  });

  it('queues whole team turns in order across handoffs and allows withdrawal from either session', async () => {
    const { team, turns, deps, count, done } = setup();
    const images = [{ mediaType: 'image/png', data: 'abcd' }];
    await team.send(request);
    await team.send({ ...request, text: '@Codex review', images });
    await team.send({ ...request, text: 'remove', images });
    await team.send({ ...request, text: 'finish', mode: 'mentions', claudeRole: 'Writer' });
    const queued = team.status(codex).queued!;
    expect(queued.map((q) => q.text)).toEqual(['@Codex review', 'remove', 'finish']);
    expect(queued[0]?.imageCount).toBe(1);
    expect(team.withdraw(codex, queued[1]!.id)).toEqual({ text: 'remove', images });
    expect(turns).toHaveLength(1);
    turns[0]!.finish('done');
    await count(2);
    expect(turns[1]!.text).toContain('Threadgarden handoff');
    turns[1]!.finish('done');
    await count(3);
    expect(turns[2]!.id).toBe(codex);
    expect(deps.start).toHaveBeenLastCalledWith(
      codex,
      expect.stringContaining('@Codex review'),
      images,
      expect.any(Function),
      expect.any(Function),
    );
    expect(team.withdraw(claude, queued[0]!.id)).toBeUndefined();
    turns[2]!.finish('done');
    await count(4);
    expect(turns[3]!.text).toContain('Your role: Writer');
    turns[3]!.finish('done');
    await done();
    expect(deps.returnMessages).not.toHaveBeenCalled();
  });

  it.each(['stop', 'failure', 'start failure'])('returns unsent messages on %s', async (reason) => {
    const { team, turns, deps, done } = setup();
    await team.send({ ...request, mode: 'mentions' });
    await team.send({ ...request, text: 'next' });
    await team.send({ ...request, text: 'last' });
    if (reason === 'stop') await team.stop({ sessionId: codex });
    else if (reason === 'failure') turns[0]!.fail(new Error('failed'));
    else {
      deps.start.mockRejectedValueOnce(new Error('failed'));
      turns[0]!.finish('done');
    }
    await done();
    expect(turns).toHaveLength(1);
    expect(deps.returnMessages).toHaveBeenCalledWith(claude, [{ text: 'next' }, { text: 'last' }]);
  });

  it('starts both assignments and retains the reservation after one fails', async () => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, mode: 'smart' });
    expect(turns[0]?.text).toContain('Plan only');
    turns[0]?.finish(split);
    await count(3);
    expect(team.status(codex).parallel).toEqual(['claude', 'codex']);
    expect(turns[1]?.text).toContain('only writable files are ["src/a.ts"]');
    expect(turns[2]?.text).toContain('only writable files are ["test/a.ts"]');
    turns[1]?.fail(new Error('failed'));
    await vi.waitFor(() => expect(team.status(claude).parallel).toEqual(['codex']));
    expect(() => team.checkSend(claude)).toThrow();
    turns[2]?.finish('done');
    await done();
    expect(team.status(codex).error).toBeTruthy();
  });
  it('stops both workers and waits for both replies before releasing the team', async () => {
    const { team, turns, count, done, deps } = setup();
    await team.send({ ...request, mode: 'smart' });
    turns[0]?.finish(split);
    await count(3);
    await team.stop({ sessionId: codex });
    expect(deps.interrupt.mock.calls).toEqual([[claude], [codex]]);
    expect(team.status(claude).running).toBe(true);
    turns[1]?.finish('');
    await done();
    expect(team.status(codex)).toEqual({ running: false });
  });
  it('honours a direct mention without planning or automatic delegation', async () => {
    const { team, turns, done } = setup();
    await team.send({ ...request, mode: 'smart', text: '@Codex review' });
    expect(turns[0]?.id).toBe(codex);
    expect(turns[0]?.text).not.toContain('Plan only');
    turns[0]?.finish('@Claude change it');
    await done();
    expect(turns).toHaveLength(1);
  });
  it('interrupts only the requested parallel worker', async () => {
    const { team, turns, count, done, deps } = setup();
    await team.send({ ...request, mode: 'smart' });
    turns[0]?.finish(split);
    await count(3);
    await team.stop({ sessionId: claude, agent: 'codex' });
    expect(deps.interrupt.mock.calls).toEqual([[codex]]);
    expect(team.status(claude).running).toBe(true);
    turns[1]?.finish('done');
    await done();
  });
  it('accepts route files and spaces and keeps planning separate from editing', async () => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, mode: 'smart' });
    expect(turns[0]?.text).not.toContain('Complete your part now');
    expect(turns[0]?.text).not.toContain('Peer role:');
    turns[0]?.finish(
      split
        .replace('src/a.ts', 'apps/desktop/src/routes/[id]/+page.svelte')
        .replace('test/a.ts', 'my tests/file.ts'),
    );
    await count(3);
    expect(turns[1]?.text).toContain('Complete your part now');
    turns[1]?.finish('done');
    turns[2]?.finish('done');
    await done();
  });
  it.each([
    'src//a',
    'a:b',
    'a\\b',
    'a\tb',
    '.git/config',
    'NUL.txt',
    'src/chat',
    'SRC/a.ts',
    'src',
    '../bad',
    '/tmp/x',
    'src/*',
    'src/./b',
  ])('falls back to one editor for %s', async (path) => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, mode: 'smart' });
    turns[0]?.finish(split.replace('test/a.ts', path));
    await count(2);
    expect(turns[1]?.id).toBe(claude);
    expect(turns[1]?.text).toContain('Complete the original request alone');
    turns[1]?.finish('done');
    await done();
  });
  it('reserves both sessions and yields the workspace only after completion', async () => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, claudeRole: 'Implement', codexRole: 'Review' });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain('Your role: Implement');
    expect(team.status(codex)).toEqual({ running: true, current: 'claude', round: 1 });
    expect(() => team.checkSend(codex)).toThrow(/Wait/);
    turns[0]?.finish('Done.');
    await count(2);
    expect(turns[1]?.id).toBe(codex);
    expect(turns[1]?.text).toContain(
      'Original user request: Write tests\nThreadgarden handoff\n[/Threadgarden team]',
    );
    expect(turns[1]?.text).toContain('Your role: Review');
    turns[1]?.finish('Approved');
    await done();
    expect(() => team.checkSend(claude)).not.toThrow();
  });
  it('routes explicit mentions and ignores delegated instructions in mentions mode', async () => {
    const { team, turns, done } = setup();
    await team.send({ ...request, mode: 'mentions', text: '@CoDeX please review' });
    expect(turns[0]?.id).toBe(codex);
    turns[0]?.finish('@Claude change this');
    await done();
    expect(turns).toHaveLength(1);
  });
  it('supports either primary and hard stops a delegation loop after the selected rounds', async () => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, mode: 'delegate', text: '@Codex lead' });
    for (let i = 0; i < 4; i++) {
      await count(i + 1);
      expect(turns[i]?.id).toBe(i % 2 === 0 ? codex : claude);
      if (i) expect(turns[i]?.text).toContain('review changes');
      turns[i]?.finish(i % 2 === 0 ? 'Finished.\n@Claude review changes' : '@Codex review changes');
    }
    await done();
    expect(turns).toHaveLength(4);
  });
  it('quotes transferred file mentions for Claude while preserving the original prompt', async () => {
    const { team, turns, count, done } = setup();
    await team.send({
      ...request,
      mode: 'delegate',
      text: '@Codex review @original.txt for me@example.test',
    });
    expect(turns[0]?.text).toContain('@original.txt');
    expect(turns[0]?.text).not.toContain('ASCII at sign');
    turns[0]?.finish('@Claude compare @peer.txt in /srv/app@v2');
    await count(2);
    expect(turns[1]?.text).toContain('＠original.txt');
    expect(turns[1]?.text).toContain('＠peer.txt');
    expect(turns[1]?.text).toContain('ASCII at sign');
    expect(turns[1]?.text).toContain('me@example.test');
    expect(turns[1]?.text).toContain('/srv/app@v2');
    turns[1]?.finish('Done');
    await done();
  });
  it('does not interpret mentions in the body as handoffs', async () => {
    const { team, turns, done } = setup();
    await team.send({ ...request, mode: 'delegate' });
    turns[0]?.finish('@Codex change this\nAll done.');
    await done();
    expect(turns).toHaveLength(1);
  });
  it('hands off a request whose mention line is followed by a list', async () => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, mode: 'delegate' });
    turns[0]?.finish(
      'Review done.\n\n@Codex fix these four findings:\n\n1. The dialling code.\n2. Service names,\n   not codes.\n- Hide zero taxes.',
    );
    await count(2);
    expect(turns[1]?.id).toBe(codex);
    expect(turns[1]?.text).toContain(
      'fix these four findings:\n\n1. The dialling code.\n2. Service names,\n   not codes.\n- Hide zero taxes.',
    );
    turns[1]?.finish('Done.');
    await done();
    expect(team.status(claude)).toEqual({ running: false });
  });
  it('reports a multi-line handoff over the limit instead of ending silently', async () => {
    const { team, turns, done } = setup();
    await team.send({ ...request, mode: 'delegate' });
    turns[0]?.finish(`@Codex fix:\n1. ${'x'.repeat(TEAM_HANDOFF_MAX)}`);
    await done();
    expect(turns).toHaveLength(1);
    expect(team.status(claude).error).toContain('over 4,000 characters');
  });
  it('hands off a final line of up to TEAM_HANDOFF_MAX characters and tells the lead the limit', async () => {
    const { team, turns, count, done } = setup();
    await team.send({ ...request, mode: 'delegate' });
    expect(turns[0]?.text).toContain('at most 4,000 characters');
    const ask = 'x'.repeat(TEAM_HANDOFF_MAX);
    turns[0]?.finish(`Plan above.\n@Codex ${ask}`);
    await count(2);
    expect(turns[1]?.id).toBe(codex);
    expect(turns[1]?.text).toContain(ask);
    turns[1]?.finish('Done.');
    await done();
    expect(team.status(claude)).toEqual({ running: false });
  });
  it('reports a handoff over the limit instead of ending silently', async () => {
    const { team, turns, deps, done } = setup();
    await team.send({ ...request, mode: 'delegate' });
    await team.send({ ...request, text: 'next' });
    turns[0]?.finish(`@Codex ${'x'.repeat(TEAM_HANDOFF_MAX + 1)}`);
    await done();
    expect(turns).toHaveLength(1);
    expect(team.status(claude).error).toBe(
      "Claude's handoff to Codex is over 4,000 characters, so Codex was not asked. Ask for a shorter handoff or send it to Codex yourself.",
    );
    expect(deps.returnMessages).toHaveBeenCalledWith(claude, [{ text: 'next' }]);
  });
  it('accepts a goal progress report up to the same limit', async () => {
    const { team, turns, count, done } = setup();
    await team.send(goal);
    expect(turns[0]?.text).toContain('at most 4,000 characters');
    turns[0]?.finish(`@progress ${'y'.repeat(TEAM_HANDOFF_MAX)}`);
    await count(2);
    await team.stop({ sessionId: claude });
    await done();
  });
  it('delivers the original task to the other member if the first is stopped while resuming', async () => {
    const { team, deps, turns, done } = setup();
    let withdraw!: () => void;
    deps.start.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          withdraw = () => reject(new Error('WITHDRAWN'));
        }),
    );
    const accepted = team.send(request);
    await team.stop({ sessionId: claude, agent: 'claude' });
    withdraw();
    await accepted;
    expect(turns).toHaveLength(1);
    expect(turns[0]?.id).toBe(codex);
    expect(turns[0]?.text).toContain('Write tests');
    expect(turns[0]?.text).not.toContain('Threadgarden handoff');
    expect(deps.interrupt).not.toHaveBeenCalled();
    turns[0]?.finish('Done.');
    await done();
  });

  it('keeps the reservation after an interrupt fails until the active agent finishes', async () => {
    const { team, deps, turns, done } = setup();
    deps.interrupt.mockRejectedValueOnce(new Error('interrupt failed'));
    await team.send(request);
    await expect(team.stop({ sessionId: claude })).rejects.toThrow('interrupt failed');
    expect(team.status(claude).running).toBe(true);
    expect(() => team.checkSend(codex)).toThrow(/Wait/);
    turns[0]?.finish('@Codex should not run');
    await done();
    expect(turns).toHaveLength(1);
  });

  it('ends a run if its second member fails and releases both reservations', async () => {
    const { team, turns, done, count } = setup();
    await team.send(request);
    turns[0]?.finish('Ready');
    await count(2);
    turns[1]?.fail(new Error('private output'));
    await done();
    expect(team.status(claude).error).toMatch(/did not finish/);
    expect(team.status(codex)).toEqual(team.status(claude));
    expect(() => team.checkSend(codex)).not.toThrow();
    expect(() => team.checkSend(claude)).not.toThrow();
  });

  it('can cancel the waiting member without interrupting the active one', async () => {
    const { team, turns, done, deps } = setup();
    await team.send(request);
    await team.stop({ sessionId: codex, agent: 'codex' });
    expect(deps.interrupt).not.toHaveBeenCalled();
    expect(team.status(claude).stopped).toEqual(['codex']);
    turns[0]?.finish('@Codex do this');
    await done();
    expect(turns).toHaveLength(1);
  });
  it('interrupts only the requested member and can then stop all', async () => {
    const { team, count, done, deps } = setup();
    await team.send(request);
    await team.stop({ sessionId: claude, agent: 'claude' });
    await count(2);
    await team.stop({ sessionId: claude });
    await done();
    expect(deps.interrupt.mock.calls).toEqual([[claude], [codex]]);
  });
  it('fails closed on a failed turn and reports the failure on both devices', async () => {
    const { team, turns, done } = setup();
    await team.send(request);
    turns[0]?.fail(new Error('sensitive provider output'));
    await done();
    expect(team.status(codex).error).toMatch(/did not finish/);
    expect(turns).toHaveLength(1);
  });
  it('rejects stale clients and busy sessions before starting', async () => {
    const { team, deps } = setup();
    await expect(team.send({ ...request, sessionId: codex })).rejects.toThrow(/active paired/);
    deps.busy.mockReturnValue(true);
    await expect(team.send(request)).rejects.toThrow(/Wait/);
    expect(deps.start).not.toHaveBeenCalled();
  });
  it('validates limits on the wire', () => {
    for (const invalid of [
      { rounds: 11 },
      { rounds: 0 },
      { rounds: 1.5 },
      { text: ' ' },
      { claudeRole: 'x'.repeat(501) },
      { mode: 'goal', goalTurns: 1 },
      { mode: 'goal', goalTurns: 101 },
    ])
      expect(methods['chat.teamSend'].params.safeParse({ ...request, ...invalid }).success).toBe(
        false,
      );
  });
});

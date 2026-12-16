import { describe, expect, it } from 'vitest';
import { TEAM_CREATE_CAPABILITY } from '@threadgarden/protocol';
import { TeamSetup, teamOffered } from '../../src/lib/components/new-chat/team-setup.svelte';

const ids = { claudeId: 'c-1', codexId: 'codex-1' };

describe('TeamSetup', () => {
  it('builds a createTeam request from the setup', () => {
    const setup = new TeamSetup();
    setup.lead = 'codex';
    setup.mode = 'delegate';
    setup.rounds = 2;
    setup.claudeRole = ' Review ';
    setup.claude.effort = 'high';
    setup.claude.permissionMode = 'plan';
    setup.codex.permissionMode = 'bypassPermissions';
    expect(
      setup.request({
        cwd: '/work',
        text: 'Check it',
        images: [],
        ...ids,
        claudeModel: 'opus',
        codexModel: 'codex:fast',
      }),
    ).toEqual({
      cwd: '/work',
      lead: 'codex',
      claude: { sessionId: 'c-1', model: 'opus', effort: 'high', permissionMode: 'plan' },
      codex: { sessionId: 'codex-1', model: 'codex:fast', permissionMode: 'bypassPermissions' },
      text: 'Check it',
      mode: 'delegate',
      rounds: 2,
      claudeRole: 'Review',
    });
  });

  it('builds a goal request and refuses /goal clear', () => {
    const setup = new TeamSetup();
    setup.goalTurns = 40;
    const base = { cwd: '/w', images: [], ...ids };
    expect(setup.request({ ...base, text: '/goal ship it' })).toMatchObject({
      mode: 'goal',
      goalTurns: 40,
    });
    expect(() => setup.request({ ...base, text: '/goal' })).toThrow(
      'Describe the goal after /goal.',
    );
    expect(() => setup.request({ ...base, text: '/goal clear' })).toThrow(
      'Use Stop all for a shared goal or switch to Claude only for /goal clear.',
    );
  });

  it('clears model picks on another machine', () => {
    const setup = new TeamSetup();
    setup.onMachine('m1');
    setup.claude.model = 'opus';
    setup.codex.effort = 'high';
    setup.lead = 'codex';
    setup.onMachine('m1');
    expect(setup.claude.model).toBe('opus');
    setup.onMachine('m2');
    expect([setup.claude.model, setup.codex.effort, setup.lead]).toEqual(['', '', 'codex']);
  });

  it('starts both agents at the default permission mode once, then keeps the picks', () => {
    const setup = new TeamSetup();
    setup.startWith('auto');
    expect([setup.claude.permissionMode, setup.codex.permissionMode]).toEqual(['auto', 'auto']);
    setup.codex.permissionMode = 'plan';
    setup.startWith('acceptEdits');
    expect([setup.claude.permissionMode, setup.codex.permissionMode]).toEqual(['auto', 'plan']);
  });

  it('seeds the chat team with its settings', () => {
    const setup = new TeamSetup();
    setup.mode = 'mentions';
    setup.codexRole = 'Test';
    expect(setup.seed()).toEqual({
      mode: 'mentions',
      rounds: 3,
      goalTurns: 20,
      claudeRole: '',
      codexRole: 'Test',
    });
  });
});

describe('teamOffered', () => {
  const all = {
    teamSetting: true,
    connected: true,
    capabilities: [TEAM_CREATE_CAPABILITY],
    codexOffered: true,
  };
  it('needs the setting, a connection, the capability and Codex', () => {
    expect(teamOffered(all)).toBe(true);
    expect(teamOffered({ ...all, teamSetting: false })).toBe(false);
    expect(teamOffered({ ...all, connected: false })).toBe(false);
    expect(teamOffered({ ...all, capabilities: ['agent-team'] })).toBe(false);
    expect(teamOffered({ ...all, codexOffered: false })).toBe(false);
  });
});

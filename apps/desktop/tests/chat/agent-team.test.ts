import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { AgentTeam, seedTeam, teamFor, teamKey } from '../../src/lib/state/agent-team.svelte';
import { ChatState } from '../../src/lib/state/chats.svelte';
import { AGENT_TEAM_KEY } from '../../src/lib/state/settings.svelte';
import { CODEX_GOAL_CAPABILITY, withoutTeamInstructions } from '@threadgarden/protocol';
import { SCOPE_CONTEXT } from '../../src/lib/state/context';
import { advertise, LOCAL, M1, setup, setupTwoMachines, summary } from '../layout/harness';
import { bashRequest, fill } from '../interaction/helpers';
import type { FakeServer } from '../service/fake-ws';

const peer = 'codex-peer';
it('seeded settings reach the team when Codex leads', () => {
  seedTeam(teamKey(LOCAL, 'seeded', 'codex-seeded'), {
    mode: 'smart',
    rounds: 5,
    goalTurns: 40,
    claudeRole: 'Plan',
    codexRole: 'Test',
  });
  const team = teamFor(new ChatState('seeded'), LOCAL, 'codex-seeded');
  expect(team).toMatchObject({
    mode: 'smart',
    rounds: 5,
    goalTurns: 40,
    claudeRole: 'Plan',
    codexRole: 'Test',
  });
  const again = teamFor(new ChatState('seeded'), LOCAL, 'codex-seeded');
  expect(again).toMatchObject({ mode: 'solo', rounds: 3, claudeRole: 'Plan', codexRole: 'Test' });
  again.claudeRole = '';
  again.codexRole = '';
});

it('remembers unsent roles for the same machine and pair until cleared', () => {
  const reopen = () => teamFor(new ChatState('roles'), LOCAL, peer);
  const team = reopen();
  team.claudeRole = 'Implement';
  team.codexRole = 'Review';
  expect(teamFor(new ChatState('roles'), M1, peer).claudeRole).toBe('');
  expect(teamFor(new ChatState('roles'), LOCAL, 'codex-other').codexRole).toBe('');
  const restored = reopen();
  restored.mode = 'both';
  expect(restored.message('roles', 'Start', [])).toMatchObject({
    claudeRole: 'Implement',
    codexRole: 'Review',
  });
  restored.claudeRole = '';
  expect(reopen()).toMatchObject({ claudeRole: '', codexRole: 'Review' });
  restored.codexRole = '';
  expect(reopen().codexRole).toBe('');
});

it('forgets only the removed machine’s team roles, including closed threads', async () => {
  const { app } = await setupTwoMachines();
  const reopen = (machine: string, id: string) =>
    teamFor(new ChatState(id), machine, `codex-${id}`);
  reopen(M1, 'a').claudeRole = 'Implement';
  reopen(M1, 'b').codexRole = 'Review';
  reopen(LOCAL, 'a').claudeRole = 'Test';
  reopen(`${M1}0`, 'b').codexRole = 'Plan';

  await app.machines.remove(M1);

  expect(reopen(M1, 'a').claudeRole).toBe('');
  expect(reopen(M1, 'b').codexRole).toBe('');
  expect(reopen(LOCAL, 'a').claudeRole).toBe('Test');
  expect(reopen(`${M1}0`, 'b').codexRole).toBe('Plan');
});

it('ignores a saved role that exceeds the team message limit', () => {
  localStorage.setItem('roles', JSON.stringify({ claude: 'x'.repeat(501), codex: 'Review' }));
  const team = new AgentTeam('roles');
  expect(team.claudeRole).toBe('');
  expect(team.codexRole).toBe('Review');
});

const configure = (server: FakeServer): void => {
  advertise(server, 'agent-team');
  advertise(server, 'agent-team-goal');
  advertise(server, CODEX_GOAL_CAPABILITY);
  let running = false;
  Object.assign(server.handlers, {
    'chat.open': (p: { sessionId: string }) => ({
      summary: summary(p.sessionId, {
        live: true,
        status: 'idle',
        totalTokens: p.sessionId === peer ? 2600 : 1400,
        agentPair: { peerId: p.sessionId === peer ? 'a' : peer, activeId: 'a' },
      }),
      header: {},
      items: [],
      hasMore: false,
      seq: 1,
    }),
    'chat.models': () => [
      {
        value: 'opus',
        displayName: 'Opus',
        description: '',
        supportedEffortLevels: ['low'],
        isDefault: true,
      },
      {
        value: 'codex:fast',
        displayName: 'Fast',
        description: '',
        supportedEffortLevels: ['high'],
      },
    ],
    'chat.setModel': () => ({}),
    'chat.setEffort': () => ({}),
    'chat.send': () => ({ queued: false }),
    'chat.teamSend': () => {
      running = true;
      return {};
    },
    'chat.teamStatus': () => (running ? { running, current: 'codex', round: 2 } : { running }),
    'chat.teamStop': (p: { agent?: string }) => {
      if (!p.agent) running = false;
      return {};
    },
    'chat.respond': () => ({}),
    'chat.commands': () => [],
    'files.suggest': () => [],
  });
};

/** `sessionId`: the agent the tab shows (Claude's `a`, or Codex's peer). */
const open = async (enabled = true, pausedPeerChoices?: boolean, sessionId = 'a') => {
  const env = await setup((server) => {
    configure(server);
    if (pausedPeerChoices) advertise(server, 'agent-team-choices');
  });
  env.app.settings.agentTeam = enabled;
  env.app.tabs.openTab(sessionId);
  render(ChatView, { props: { ref: { machineId: LOCAL, sessionId } }, context: env.context });
  await waitFor(() => expect(env.app.chats.get(sessionId)?.loaded).toBe(true));
  await waitFor(() => expect(env.app.chats.get(sessionId)?.peer?.loaded).toBe(true));
  if (pausedPeerChoices !== undefined) env.app.chats.get(sessionId)!.peer!.status = 'paused';
  return env;
};

const mode = () => screen.findByRole('combobox', { name: 'Team' });
const message = () => screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;

it('restores roles when the pair reopens with Codex active', async () => {
  teamFor(new ChatState('a'), LOCAL, peer).claudeRole = 'Implement';
  const { server } = await open(true, undefined, peer);
  await userEvent.selectOptions(await mode(), 'both');
  await fill(message(), 'Start');
  await userEvent.keyboard('{Enter}');
  await waitFor(() =>
    expect(server.calls('chat.teamSend')[0]?.params).toMatchObject({
      sessionId: peer,
      claudeRole: 'Implement',
    }),
  );
});

it('routes /goal through the team with a separate turn budget', async () => {
  const { server } = await open();
  await userEvent.selectOptions(await mode(), 'both');
  await userEvent.click(screen.getByRole('button', { name: 'Team settings' }));
  const budget = screen.getByRole('combobox', { name: 'Goal turn budget' }) as HTMLSelectElement;
  expect(budget.value).toBe('20');
  expect([...budget.options].map((option) => Number(option.value))).toEqual([
    4, 10, 20, 40, 60, 100,
  ]);
  await userEvent.selectOptions(budget, '40');
  await fill(message(), '/goal Fix tests');
  await userEvent.keyboard('{Enter}');
  await waitFor(() =>
    expect(server.calls('chat.teamSend')[0]?.params).toMatchObject({
      mode: 'goal',
      text: '/goal Fix tests',
      goalTurns: 40,
    }),
  );
  expect(server.calls('chat.send')).toHaveLength(0);
});

it.each([
  ['Claude', 'a'],
  ['Codex', peer],
])('offers and starts the shared /goal while %s is active', async (_agent, sessionId) => {
  const { server } = await open(true, undefined, sessionId);
  await userEvent.selectOptions(await mode(), 'both');
  await fill(message(), '/goal');
  const list = await screen.findByRole('listbox', { name: 'Commands' });
  const goals = within(list)
    .getAllByRole('option')
    .filter((option) => /^\/goal\b/.test(option.textContent?.trim() ?? ''));
  expect(goals).toHaveLength(1);
  expect(goals[0]!.textContent).toContain('Alternate Claude and Codex');
  await fill(message(), '/goal ship it');
  // A message for the team, not Codex's own goal command.
  expect(screen.queryByRole('button', { name: 'Run /goal' })).toBeNull();
  expect(screen.queryByText(/Send to view the goal/)).toBeNull();
  await userEvent.keyboard('{Enter}');
  await waitFor(() =>
    expect(server.calls('chat.teamSend')[0]?.params).toMatchObject({
      sessionId,
      mode: 'goal',
      text: '/goal ship it',
    }),
  );
  expect(server.calls('codex.goal')).toHaveLength(0);
  expect(server.calls('chat.send')).toHaveLength(0);
  expect(screen.queryByText(/Switch to solo Codex/)).toBeNull();
});

it('requires a goal and keeps ordinary commands bounded', () => {
  const team = new AgentTeam();
  team.mode = 'delegate';
  expect(() => team.message('a', '/goal ', [])).toThrow(/Describe/);
  expect(() => team.message('a', '/goal clear', [])).toThrow(/Stop all/);
  expect(team.message('a', '/goals', []).mode).toBe('delegate');
  expect(team.message('a', '/goal fix', []).goalTurns).toBe(20);
  expect(team.message('a', 'fix', []).goalTurns).toBeUndefined();
  expect(
    withoutTeamInstructions('[Threadgarden team · Claude · round 11]\n[/Threadgarden team]\nHello'),
  ).toBe('Hello');
});

it('does not discard a slow status reply when the next poll is due', async () => {
  const { client, server } = await setup();
  const team = new AgentTeam();
  server.silent.add('chat.teamStatus');
  team.poll(client, 'a');
  team.poll(client, 'a');
  expect(server.calls('chat.teamStatus')).toHaveLength(1);
  const first = server.calls('chat.teamStatus')[0]!;
  server.live!.deliver({ id: first.id, result: { running: true, current: 'codex' } });
  await waitFor(() => expect(team.status.current).toBe('codex'));
  team.poll(client, 'a');
  const second = server.calls('chat.teamStatus')[1]!;
  const explicit = team.refresh(client, 'a');
  const latest = server.calls('chat.teamStatus')[2]!;
  server.live!.deliver({ id: latest.id, result: { running: false } });
  await explicit;
  server.live!.deliver({ id: second.id, result: { running: true } });
  await Promise.resolve();
  expect(team.status.running).toBe(false);
});

it('keeps teams opt-in on this device and uses the ordinary send path by default', async () => {
  const env = await open(false);
  expect(screen.queryByRole('combobox', { name: 'Team' })).toBeNull();
  await fill(message(), 'Solo task');
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(env.server.calls('chat.send')).toHaveLength(1));
  expect(env.server.calls('chat.teamSend')).toHaveLength(0);
});

it('saves the experiment in the device UI settings', async () => {
  const env = await setup();
  render(SettingsDialog, { context: env.context });
  env.app.interaction.settingsOpen = true;
  const dialog = within(await screen.findByRole('dialog', { name: /settings/i }));
  await userEvent.click(dialog.getByRole('tab', { name: 'Agents' }));
  const box = dialog.getByRole('checkbox', {
    name: /Claude and Codex together/,
  }) as HTMLInputElement;
  expect(box.checked).toBe(false);
  await userEvent.click(box);
  expect(env.app.settings.agentTeam).toBe(false);
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(env.app.settings.agentTeam).toBe(true));
  expect(env.server.calls('uiState.set').map((c) => c.params)).toContainEqual({
    key: AGENT_TEAM_KEY,
    value: true,
  });
  expect(env.server.calls('settings.set')).toHaveLength(0);
});

it.each([true, false])('gates paused peer controls on host support (%s)', async (supported) => {
  await open(true, supported);
  await userEvent.selectOptions(await mode(), 'both');
  expect(screen.queryByRole('combobox', { name: 'Codex model' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Team settings' }));
  const model = screen.getByRole('combobox', { name: 'Codex model' }) as HTMLSelectElement;
  await waitFor(() => expect(model.disabled).toBe(!supported));
});

it('offers both sleeping agents their own effort levels and refreshes the list on resume', async () => {
  const { server, app } = await open(true, true);
  const claude = app.chats.get('a')!;
  claude.status = 'paused';
  claude.header = { model: 'claude-opus-5-6', effort: 'medium' };
  claude.peer!.header = { model: 'codex:default', effort: 'medium' };
  const opus = {
    value: 'opus',
    resolvedModel: 'claude-opus-5-6',
    displayName: 'Opus 5.6',
    description: '',
    supportedEffortLevels: ['medium', 'max'],
  };
  const fast = {
    value: 'codex:fast',
    displayName: 'Fast',
    description: '',
    isDefault: true,
    supportedEffortLevels: ['medium', 'xhigh'],
  };
  const mini = {
    ...fast,
    value: 'codex:mini',
    displayName: 'Mini',
    isDefault: false,
    supportedEffortLevels: ['low'],
  };
  server.handlers['chat.models'] = () => [opus, fast, mini];
  claude.models = null;
  await userEvent.selectOptions(await mode(), 'both');
  await userEvent.click(screen.getByRole('button', { name: 'Team settings' }));
  const picker = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
  await waitFor(() => expect(picker('Claude model').value).toBe('opus'));
  expect(picker('Claude model').selectedOptions[0]?.text).toBe('Opus 5.6');
  expect(picker('Codex model').value).toBe('codex:fast');
  await userEvent.selectOptions(picker('Claude effort'), 'max');
  await userEvent.selectOptions(picker('Codex effort'), 'xhigh');
  expect(server.calls('chat.setEffort').map((c) => c.params)).toEqual([
    { sessionId: 'a', value: 'max' },
    { sessionId: peer, value: 'xhigh' },
  ]);
  expect(server.calls('chat.wake')).toHaveLength(0);
  expect(server.calls('chat.send')).toHaveLength(0);
  await userEvent.selectOptions(picker('Codex model'), 'codex:mini');
  await waitFor(() =>
    expect(picker('Codex effort').selectedOptions[0]?.text).toBe('Default effort'),
  );
  expect(within(picker('Codex effort')).queryByText('xhigh')).toBeNull();
  server.handlers['chat.models'] = () => [{ ...mini, supportedEffortLevels: ['low', 'medium'] }];
  server.push('chat.status', { sessionId: peer, status: 'idle', seq: 2 });
  await waitFor(() => expect(picker('Codex effort').options).toHaveLength(3));
});

it('shows provider-specific team controls and changes the peer during a run', async () => {
  const { server } = await open();
  await userEvent.selectOptions(await mode(), 'both');
  await userEvent.click(screen.getByRole('button', { name: 'Team settings' }));
  const picker = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement;
  await waitFor(() => expect(picker('Claude model').value).toBe('opus'));
  expect(picker('Claude effort').disabled).toBe(false);
  expect(within(picker('Claude model')).queryByText('Fast')).toBeNull();
  await fill(message(), 'Work together');
  await userEvent.keyboard('{Enter}');
  await screen.findByText('Team · Round 2');
  await userEvent.selectOptions(picker('Codex model'), 'codex:fast');
  await userEvent.selectOptions(picker('Codex effort'), 'high');
  expect(server.calls('chat.setModel')[0]?.params).toEqual({
    sessionId: peer,
    value: 'codex:fast',
  });
  expect(server.calls('chat.setEffort')[0]?.params).toEqual({ sessionId: peer, value: 'high' });
});

it('queues a follow-up during a team turn and recalls it for editing', async () => {
  const { server } = await open();
  await userEvent.selectOptions(await mode(), 'delegate');
  await fill(message(), 'Start');
  await userEvent.keyboard('{Enter}');
  await screen.findByText('Team · Round 2');
  const queued = [{ id: 'later', text: 'Review changes', ts: 1 }];
  Object.assign(server.handlers, {
    'chat.teamStatus': () => ({ running: true, current: 'codex', queued }),
    'chat.withdraw': () => ({ text: queued.pop()!.text }),
  });
  await fill(message(), 'Review changes');
  await userEvent.click(screen.getByRole('button', { name: 'Queue message' }));
  await screen.findByText('1 message queued');
  expect(server.calls('chat.teamSend')[1]?.params).toMatchObject({
    sessionId: 'a',
    mode: 'delegate',
    text: 'Review changes',
  });
  expect(server.calls('chat.send')).toHaveLength(0);
  await userEvent.click(message());
  await userEvent.keyboard('{ArrowUp}');
  await waitFor(() => expect(message().textContent).toContain('Review changes'));
  expect(server.calls('chat.withdraw')[0]?.params).toEqual({ sessionId: 'a', messageId: 'later' });
  await waitFor(() => expect(screen.queryByText('1 message queued')).toBeNull());
});

it('sends bounded delegation with roles, shows individual usage, and supports individual and team stop', async () => {
  const env = await open();
  await userEvent.selectOptions(await mode(), 'delegate');
  await userEvent.click(screen.getByRole('button', { name: 'Team settings' }));
  await userEvent.click(screen.getByText(/Roles.*rounds max/));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Max rounds' }), '5');
  await userEvent.type(screen.getByRole('textbox', { name: 'Codex role' }), 'Review changes');
  expect(screen.getByText('2.6k tokens')).toBeTruthy();
  expect(screen.getByText('1.4k tokens')).toBeTruthy();
  await fill(message(), 'Build a calculator');
  await userEvent.keyboard('{Enter}');
  await screen.findByText('Team · Round 2');
  expect(env.server.calls('chat.teamSend')[0]?.params).toEqual({
    sessionId: 'a',
    text: 'Build a calculator',
    mode: 'delegate',
    rounds: 5,
    codexRole: 'Review changes',
  });
  expect(env.server.calls('chat.send')).toHaveLength(0);
  await userEvent.click(screen.getByRole('button', { name: 'Stop Claude' }));
  await waitFor(() =>
    expect(env.server.calls('chat.teamStop')[0]?.params).toEqual({
      sessionId: 'a',
      agent: 'claude',
    }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Stop all' }));
  await mode();
  expect(env.server.calls('chat.teamStop')[1]?.params).toEqual({ sessionId: 'a' });
});

it('sends a mention to the paired machine and routes a peer permission to its native session', async () => {
  const env = await setupTwoMachines({ configureRemote: configure });
  const scope = env.app.scopes.get(M1)!;
  env.app.settings.agentTeam = true;
  env.app.tabs.openTab({ machineId: M1, sessionId: 'a' });
  env.context.set(SCOPE_CONTEXT, scope);
  render(ChatView, { props: { ref: { machineId: M1, sessionId: 'a' } }, context: env.context });
  await waitFor(() => expect(scope.chats.get('a')?.loaded).toBe(true));
  await waitFor(() => expect(scope.chats.get('a')?.peer?.loaded).toBe(true));
  await userEvent.selectOptions(await mode(), 'mentions');
  await fill(message(), '@Codex review this');
  await userEvent.keyboard('{Enter}');
  await waitFor(() =>
    expect(env.remote.calls('chat.teamSend')[0]?.params).toMatchObject({
      mode: 'mentions',
      text: '@Codex review this',
    }),
  );
  expect(env.server.calls('chat.teamSend')).toHaveLength(0);
  env.remote.push('chat.items', { sessionId: peer, seq: 2, items: [bashRequest()] });
  await screen.findByText('Codex needs your answer');
  await userEvent.click(screen.getByRole('button', { name: 'Allow' }));
  await waitFor(() =>
    expect(env.remote.calls('chat.respond')[0]?.params).toMatchObject({
      sessionId: peer,
      requestId: 'r1',
      decision: 'allow',
    }),
  );
});

it('keeps the draft when the peer cannot resume', async () => {
  const env = await open();
  env.app.chats.get(peer)!.status = 'history';
  env.server.handlers['chat.resumeCheck'] = () => ({
    status: 'blocked',
    reason: 'Open in terminal',
    recentlyModified: false,
  });
  await userEvent.selectOptions(await mode(), 'both');
  await fill(message(), 'Check this');
  await userEvent.keyboard('{Enter}');
  await screen.findByText(/Codex cannot resume/);
  expect(message().textContent).toContain('Check this');
  expect(env.server.calls('chat.teamSend')).toHaveLength(0);
});

it('removes a complete team instruction envelope only at the start of a message', () => {
  const prefix = '[Threadgarden team · Codex · round 2]\nrole\n[/Threadgarden team]\n';
  expect(withoutTeamInstructions(prefix + 'Hello')).toBe('Hello');
  const generated = prefix.replace('role', 'task with\nmany lines\nThreadgarden handoff');
  expect(withoutTeamInstructions(generated + 'Review it')).toBe('[Threadgarden] Review it');
  expect(withoutTeamInstructions('Quote: ' + prefix)).toBe('Quote: ' + prefix);
  expect(withoutTeamInstructions(prefix.split('[/')[0]!)).toBe(prefix.split('[/')[0]!);
});

import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { TEAM_CREATE_CAPABILITY, TEAM_GOAL_CAPABILITY } from '@threadgarden/protocol';
import { beforeEach, expect, it, vi } from 'vitest';
import NewChatDialog from '../../src/lib/components/NewChatDialog.svelte';
import { teamSetup } from '../../src/lib/components/new-chat/team-setup.svelte';
import { advertise, here, LOCAL, project, setup } from '../layout/harness';
import { fill } from '../interaction/helpers';
import { RpcFail, type FakeServer } from '../service/fake-ws';

vi.setConfig({ testTimeout: 20_000 });

const claude = {
  value: 'opus',
  displayName: 'Opus',
  description: '',
  isDefault: true,
  supportedEffortLevels: ['low', 'high'],
};
const codexDefault = {
  value: 'codex:default',
  displayName: 'Codex Default',
  description: '',
  isDefault: true,
  supportedEffortLevels: ['medium'],
};
const codexFast = {
  value: 'codex:fast',
  displayName: 'Codex Fast',
  description: '',
  supportedEffortLevels: ['low', 'medium'],
};

beforeEach(() => {
  teamSetup.mode = 'both';
  teamSetup.lead = 'claude';
  teamSetup.rounds = 3;
  teamSetup.claudeRole = '';
  teamSetup.codexRole = '';
  teamSetup.claude = { model: '', effort: '', permissionMode: 'default' };
  teamSetup.codex = { model: '', effort: '', permissionMode: 'default' };
});

const open = async (
  o: { team?: boolean; caps?: string[]; codex?: boolean; configure?: (s: FakeServer) => void } = {},
) => {
  const env = await setup((s) => {
    s.handlers['projects.list'] = () => [project('p1', 'alpha')];
    s.handlers['chat.models'] = () =>
      o.codex === false ? [claude] : [claude, codexDefault, codexFast];
    s.handlers['chat.commands'] = () => [];
    s.handlers['files.suggest'] = () => [];
    s.handlers['chat.createTeam'] = (p) => ({
      sessionId:
        (p as { lead: string; claude: { sessionId: string }; codex: { sessionId: string } })
          .lead === 'codex'
          ? (p as { codex: { sessionId: string } }).codex.sessionId
          : (p as { claude: { sessionId: string } }).claude.sessionId,
    });
    advertise(s, ...(o.caps ?? [TEAM_CREATE_CAPABILITY, TEAM_GOAL_CAPABILITY]));
    o.configure?.(s);
  });
  env.app.settings.agentTeam = o.team ?? true;
  await env.app.places.refresh();
  env.app.interaction.openNewChat('/work/alpha', LOCAL);
  render(NewChatDialog, { context: env.context });
  const dialog = await screen.findByRole('dialog', { name: /new chat/i });
  await within(dialog).findByRole('option', { name: 'Opus' });
  return { ...env, dialog };
};

const teamRadio = (dialog: HTMLElement) =>
  within(dialog).queryByRole('radio', { name: 'Claude + Codex' });

it('offers Claude + Codex only with the team setting, the capability and Codex', async () => {
  const on = await open();
  expect(teamRadio(on.dialog)).not.toBeNull();
  on.app.interaction.closeNewChat();
  document.body.innerHTML = '';
  expect(teamRadio((await open({ team: false })).dialog)).toBeNull();
  document.body.innerHTML = '';
  expect(teamRadio((await open({ caps: [] })).dialog)).toBeNull();
  document.body.innerHTML = '';
  const noCodex = await open({ codex: false });
  await within(noCodex.dialog).findByText(/Claude Code starts/);
  expect(teamRadio(noCodex.dialog)).toBeNull();
});

it('starts a team with every setting', async () => {
  const { dialog, server, app } = await open();
  await userEvent.click(teamRadio(dialog)!);
  const d = within(dialog);
  await userEvent.selectOptions(d.getByRole('combobox', { name: 'Starts' }), 'codex');
  await userEvent.selectOptions(d.getByRole('combobox', { name: 'Team mode' }), 'mentions');
  await userEvent.selectOptions(d.getByRole('combobox', { name: 'Codex model' }), 'codex:fast');
  await userEvent.selectOptions(d.getByRole('combobox', { name: 'Claude effort' }), 'high');
  await userEvent.selectOptions(
    d.getByRole('combobox', { name: 'Claude permission mode' }),
    'plan',
  );
  await userEvent.click(d.getByRole('button', { name: /Team settings/ }));
  await userEvent.type(d.getByRole('textbox', { name: 'Claude role' }), 'Plan');
  const field = d.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  expect(field.dataset.placeholder).toBe('What should the team do?');
  await fill(field, 'Check it');
  await fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(server.calls('chat.createTeam')).toHaveLength(1));
  const params = server.calls('chat.createTeam')[0]!.params as Record<string, unknown> & {
    claude: { sessionId: string };
    codex: { sessionId: string };
  };
  expect(params).toMatchObject({
    cwd: '/work/alpha',
    lead: 'codex',
    mode: 'mentions',
    rounds: 3,
    text: 'Check it',
    claudeRole: 'Plan',
    claude: { model: 'opus', effort: 'high', permissionMode: 'plan' },
    codex: { model: 'codex:fast', permissionMode: 'default' },
  });
  expect(params.codex.sessionId).toMatch(/^codex-/);
  expect(params.claude.sessionId).not.toMatch(/^codex-/);
  await waitFor(() => expect(app.tabs.active).toBe(here(params.codex.sessionId)));
  expect(server.calls('chat.create')).toHaveLength(0);
});

it('refuses to start a team on a machine that is not connected', async () => {
  const { dialog, server } = await open();
  await userEvent.click(teamRadio(dialog)!);
  server.refuse = true;
  server.drop();
  const field = within(dialog).getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  await fill(field, 'Check it');
  await fireEvent.keyDown(field, { key: 'Enter' });
  expect((await within(dialog).findByRole('alert')).textContent).toContain(
    'Connect to this machine to start a team.',
  );
  expect(server.calls('chat.createTeam')).toHaveLength(0);
  expect(server.calls('chat.create')).toHaveLength(0);
});

it('keeps the team choices for the next open', async () => {
  const { dialog, app } = await open();
  await userEvent.click(teamRadio(dialog)!);
  await userEvent.selectOptions(
    within(dialog).getByRole('combobox', { name: 'Team mode' }),
    'delegate',
  );
  app.interaction.closeNewChat();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  app.interaction.openNewChat('/work/alpha', LOCAL);
  const again = await screen.findByRole('dialog', { name: /new chat/i });
  expect((teamRadio(again) as HTMLInputElement).checked).toBe(true);
  expect(
    (within(again).getByRole('combobox', { name: 'Team mode' }) as HTMLSelectElement).value,
  ).toBe('delegate');
});

it('resends with the same ids after a failure', async () => {
  let fail = true;
  const { dialog, server } = await open({
    configure: (s) => {
      const answer = s.handlers['chat.createTeam']!;
      s.handlers['chat.createTeam'] = (p) => {
        if (fail) {
          fail = false;
          throw new RpcFail('SPAWN_FAILED', 'spawn failed');
        }
        return answer(p);
      };
    },
  });
  await userEvent.click(teamRadio(dialog)!);
  const field = within(dialog).getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  await fill(field, 'Check it');
  await fireEvent.keyDown(field, { key: 'Enter' });
  await within(dialog).findByRole('alert');
  // The composer takes Enter again once its first try has returned.
  await waitFor(async () => {
    if (server.calls('chat.createTeam').length < 2)
      await fireEvent.keyDown(field, { key: 'Enter' });
    expect(server.calls('chat.createTeam')).toHaveLength(2);
  });
  const [a, b] = server
    .calls('chat.createTeam')
    .map((c) => c.params as { claude: { sessionId: string } });
  expect(b!.claude.sessionId).toBe(a!.claude.sessionId);
});

it('a Codex-led team starts with /goal as a shared goal', async () => {
  const { dialog, server } = await open();
  await userEvent.click(teamRadio(dialog)!);
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Starts' }), 'codex');
  const field = within(dialog).getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  await fill(field, '/goal ship the fix');
  await fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(server.calls('chat.createTeam')).toHaveLength(1));
  expect(server.calls('chat.createTeam')[0]!.params).toMatchObject({
    lead: 'codex',
    mode: 'goal',
    goalTurns: 20,
    text: '/goal ship the fix',
  });
});

it('refuses /goal clear with the chat copy before making a project', async () => {
  const { dialog, server } = await open({
    configure: (s) => {
      Object.assign(s.handlers, {
        'projects.createIn': () => ({ path: '/work' }),
        'github.status': () => ({ ready: false, login: null, problem: null }),
        'projects.create': () => ({ path: '/work/plant', repo: null, problem: null }),
      });
    },
  });
  await userEvent.click(teamRadio(dialog)!);
  await userEvent.click(within(dialog).getByRole('tab', { name: 'New project' }));
  await userEvent.type(await within(dialog).findByRole('textbox', { name: /name/i }), 'plant');
  const field = within(dialog).getByRole('textbox', { name: /message/i }) as HTMLDivElement;
  await fill(field, '/goal clear');
  await fireEvent.keyDown(field, { key: 'Enter' });
  expect((await within(dialog).findByRole('alert')).textContent).toContain(
    'Use Stop all for a shared goal or switch to Claude only for /goal clear.',
  );
  expect(server.calls('projects.create')).toHaveLength(0);
  expect(server.calls('chat.createTeam')).toHaveLength(0);
});

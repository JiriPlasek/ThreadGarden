import { screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { SHELL_CAPABILITY } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import {
  bestMatch,
  bySource,
  findSkills,
  skillsOf,
  startWithSkill,
} from '../../src/lib/components/composer/skills';
import type { SlashCommand } from '../../src/lib/state/interaction.svelte';
import { renderChat as renderMcpChat } from '../chat/mcp-harness';
import { fill, pushStatus, renderChat, SID } from './helpers';

const row = (name: string, description = '', skill: string | null = name): SlashCommand => ({
  name,
  description,
  argumentHint: '',
  skill,
});

const COMMANDS: SlashCommand[] = [
  row('deploy', 'Ship the app to a server'),
  row('kit:review', '(Kit tools) Review a pull request'),
  row('kit:plan', '(Kit tools) Plan a task'),
  row('pdf', 'Read and merge documents', 'office:pdf'),
  row('compact', 'Compact the conversation', null),
  row('model', 'Set the model', null),
];

/** As a service sends them that doesn't say which are skills. */
const UNMARKED: SlashCommand[] = COMMANDS.map(({ name, description, argumentHint }) => ({
  name,
  description,
  argumentHint,
}));

describe('skills of a command list', () => {
  const skills = skillsOf(COMMANDS);

  it('takes the skills only, by name', () => {
    expect(skills.map((s) => s.name)).toEqual(['deploy', 'kit:plan', 'kit:review', 'pdf']);
  });

  it('has none in a list that does not mark them (an older service)', () => {
    expect(skillsOf(UNMARKED)).toEqual([]);
  });

  it('leaves out names Threadgarden handles itself, and repeated ones', () => {
    expect(skillsOf([row('mcp'), row('deploy'), row('deploy')]).map((s) => s.name)).toEqual([
      'deploy',
    ]);
  });

  it('groups by the plugin a name gives, the rest first without a group', () => {
    expect(bySource(skills).map((g) => [g.source, g.skills.map((s) => s.label)])).toEqual([
      [null, ['deploy']],
      ['kit', ['plan', 'review']],
      ['office', ['pdf']],
    ]);
  });

  it("drops the plugin's name from its descriptions: the group says it", () => {
    const text = (list: SlashCommand[]) => skillsOf(list).map((s) => s.summary);
    expect(text(COMMANDS)).toEqual([
      'Ship the app to a server',
      'Plan a task',
      'Review a pull request',
      'Read and merge documents',
    ]);
    expect(text([row('kit:a', '(Kit) One')])).toEqual(['One']);
    expect(text([row('kit:a', '(beta) One')])).toEqual(['(beta) One']);
    expect(text([row('a', '(beta) One'), row('b', '(beta) Two')])).toEqual([
      '(beta) One',
      '(beta) Two',
    ]);
  });

  it('finds every word, in any order, in the name or the description', () => {
    const names = (q: string) => findSkills(skills, q).map((s) => s.name);
    expect(names('')).toHaveLength(4);
    expect(names('request KIT')).toEqual(['kit:review']);
    expect(names('office')).toEqual(['pdf']);
    expect(names('merge plan')).toEqual([]);
  });

  it('selects the closest name first', () => {
    const list = skillsOf([row('docx', 'Not for pdf files'), row('my-pdf'), row('pdf')]);
    expect(bestMatch(findSkills(list, 'pdf'), 'pdf')).toBe('pdf');
    expect(bestMatch(findSkills(list, 'files'), 'files')).toBe('docx');
    expect(bestMatch(list, '')).toBe('docx');
    expect(bestMatch([], 'x')).toBeUndefined();
  });

  it('puts a skill in front of the message, in place of one already there', () => {
    const put = (text: string, name = 'deploy') => {
      const { end, insert } = startWithSkill(text, name, skills);
      return insert + text.slice(end);
    };
    expect(put('')).toBe('/deploy ');
    expect(put('to staging')).toBe('/deploy to staging');
    expect(put('  to staging')).toBe('/deploy to staging');
    expect(put('/kit:plan')).toBe('/deploy ');
    expect(put('/kit:plan the move')).toBe('/deploy the move');
    expect(put('/kit:plan\nthe move')).toBe('/deploy\nthe move');
    // Under its full name too.
    expect(put('/office:pdf a.pdf')).toBe('/deploy a.pdf');
    // Not a skill: a path, or a command.
    expect(put('/tmp is full')).toBe('/deploy /tmp is full');
    expect(put('/kit:planner x')).toBe('/deploy /kit:planner x');
  });
});

describe('the Skills button', () => {
  const button = () => screen.queryByRole('button', { name: 'Skills' });
  const chat = (commands: () => unknown, o: Parameters<typeof renderChat>[0] = {}) =>
    renderChat({
      ...o,
      configure: (s) => {
        s.handlers['chat.commands'] = commands;
        o.configure?.(s);
      },
    });
  const open = async () => {
    const trigger = await screen.findByRole('button', { name: 'Skills' });
    // jsdom has no layout, and bits-ui hides a popover whose anchor has no rect.
    trigger.closest('[data-composer]')!.getClientRects = () =>
      [new DOMRect(0, 0, 24, 24)] as unknown as DOMRectList;
    await userEvent.click(trigger);
    const search = await screen.findByRole('combobox', { name: 'Search skills' });
    await waitFor(() => expect(document.activeElement).toBe(search));
    return { search, list: screen.getByRole('listbox', { name: 'Skills' }) };
  };
  const selected = () =>
    screen
      .getAllByRole('option')
      .filter((o) => o.closest('[aria-label="Skills"]') && o.ariaSelected === 'true')
      .map((o) => o.getAttribute('data-skill'));

  it('lists the skills; typing filters and Enter puts one in the message, unsent', async () => {
    const { server, composer } = await chat(() => COMMANDS);
    await fill(composer(), 'for the login page');
    const { search, list } = await open();
    expect(within(list).getAllByRole('option')).toHaveLength(4);
    expect(within(list).getByRole('group', { name: 'kit' })).toBeTruthy();
    expect(list.textContent).not.toContain('compact');
    await userEvent.type(search, 'task kit');
    expect(within(list).getAllByRole('option')).toHaveLength(1);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(composer().textContent).toBe('/kit:plan for the login page'));
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Search skills' })).toBeNull(),
    );
    await userEvent.keyboard('!');
    expect(composer().textContent).toBe('/kit:plan for the login page!');
    expect(server.calls('chat.send')).toHaveLength(0);

    // Another one takes its place.
    const again = await open();
    await userEvent.click(within(again.list).getByRole('option', { name: /deploy/ }));
    await waitFor(() => expect(composer().textContent).toBe('/deploy for the login page!'));
  });

  it('the arrows move through the groups and wrap', async () => {
    const { composer } = await chat(() => COMMANDS);
    await open();
    expect(selected()).toEqual(['deploy']);
    await userEvent.keyboard('{ArrowDown}');
    expect(selected()).toEqual(['kit:plan']);
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    expect(selected()).toEqual(['pdf']);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(composer().textContent).toBe('/pdf '));
  });

  it('says so when nothing matches, and Enter then does nothing', async () => {
    const { composer } = await chat(() => COMMANDS);
    const { search } = await open();
    await userEvent.type(search, 'zzz{Enter}');
    expect(screen.getByText('No matching skills')).toBeTruthy();
    expect(composer().textContent).toBe('');
  });

  it('Esc closes it, returns to the message and does not stop the chat', async () => {
    const { server, composer } = await chat(() => COMMANDS, { status: 'working' });
    await fill(composer(), 'half a thought');
    await open();
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('combobox', { name: 'Search skills' })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(composer().textContent).toBe('half a thought');
    expect(server.calls('chat.interrupt')).toHaveLength(0);
  });

  it('is not there without skills, or when the service does not mark them', async () => {
    const { server } = await chat(() => UNMARKED);
    await waitFor(() => expect(server.calls('chat.commands').length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));
    expect(button()).toBeNull();
  });

  it('comes once the first turn told which commands are skills', async () => {
    let told = false;
    const { server } = await chat(() => (told ? COMMANDS : UNMARKED), { status: 'working' });
    await waitFor(() => expect(server.calls('chat.commands').length).toBeGreaterThan(0));
    expect(button()).toBeNull();
    told = true;
    pushStatus(server, 2, 'idle');
    expect(await screen.findByRole('button', { name: 'Skills' })).toBeTruthy();
  });

  it('opening it asks again: a skill added meanwhile is listed', async () => {
    let commands = COMMANDS;
    const { server } = await chat(() => commands);
    await screen.findByRole('button', { name: 'Skills' });
    commands = [...COMMANDS, row('brand-new')];
    const { list } = await open();
    expect(await within(list).findByRole('option', { name: /brand-new/ })).toBeTruthy();
    expect(server.calls('chat.commands').at(-1)!.params).toEqual({ sessionId: SID });
  });

  it('keeps the list when a process just started has not named its skills yet', async () => {
    let commands = COMMANDS;
    const { server } = await chat(() => commands);
    await screen.findByRole('button', { name: 'Skills' });
    commands = UNMARKED;
    const before = server.calls('chat.commands').length;
    const { list } = await open();
    await waitFor(() => expect(server.calls('chat.commands').length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(list).getAllByRole('option')).toHaveLength(4);
  });

  it("comes after a turn when the list before it, another project's, had no skills", async () => {
    let commands = [row('compact', '', null)];
    const { server } = await chat(() => commands, { status: 'working' });
    await waitFor(() => expect(server.calls('chat.commands').length).toBeGreaterThan(0));
    commands = COMMANDS;
    pushStatus(server, 2, 'idle');
    expect(await screen.findByRole('button', { name: 'Skills' })).toBeTruthy();
  });

  it('is off while the box holds a ! command', async () => {
    await renderMcpChat({ commands: COMMANDS, capabilities: ['remote', SHELL_CAPABILITY] });
    const box = screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
    await screen.findByRole('button', { name: 'Skills' });
    await fill(box, '! ls');
    await waitFor(() => expect((button() as HTMLButtonElement).disabled).toBe(true));
    await fill(box, 'ls');
    await waitFor(() => expect((button() as HTMLButtonElement).disabled).toBe(false));
  });

  it('inserts a native $skill in a live Codex chat, including a name shared with a control', async () => {
    const sessionId = 'codex-11111111-2222-4333-8444-555555555555';
    const { server } = await renderMcpChat({
      sessionId,
      commands: [row('model'), row('deploy'), row('compact', '', null)],
    });
    const field = screen.getByRole('textbox', { name: /message/i }) as HTMLDivElement;
    await fill(field, 'to staging');
    const { list } = await open();
    await userEvent.click(within(list).getByRole('option', { name: 'deploy' }));
    await waitFor(() => expect(field.textContent).toBe('$deploy to staging'));
    expect(server.calls('chat.commands')[0]!.params).toEqual({ sessionId });
    const again = await open();
    await userEvent.click(within(again.list).getByRole('option', { name: 'model' }));
    await waitFor(() => expect(field.textContent).toBe('$model to staging'));
    expect(server.calls('chat.send')).toHaveLength(0);
  });
});

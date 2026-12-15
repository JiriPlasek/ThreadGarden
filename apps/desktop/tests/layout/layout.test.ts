import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import AgentsStrip from '../../src/lib/components/layout/AgentsStrip.svelte';
import ChatList from '../../src/lib/components/layout/ChatList.svelte';
import PlacesColumn from '../../src/lib/components/layout/PlacesColumn.svelte';
import StatusIcon from '../../src/lib/components/layout/StatusIcon.svelte';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { here, project, setup, summary } from './harness';

type ListParams = { place: { kind: string; projectId?: string }; query?: string };

describe('places column', () => {
  it('needs-you folder shows badge count', async () => {
    const { context } = await setup((server) => {
      server.handlers['places.counts'] = () => ({ needsYou: 3, running: 2, all: 40 });
    });
    render(PlacesColumn, { context });
    const folder = await screen.findByRole('button', { name: /needs you/i });
    await waitFor(() => expect(within(folder).getByText('3')).toBeTruthy());
    const running = screen.getByRole('button', { name: /running/i });
    expect(within(running).getByText('2')).toBeTruthy();
  });

  it('selecting a project filters list', async () => {
    const all = [
      summary('a1', { projectId: 'p1', title: 'alpha one' }),
      summary('b1', { projectId: 'p2', title: 'beta one' }),
      summary('a2', { projectId: 'p1', title: 'alpha two' }),
    ];
    const { server, app, context } = await setup((server) => {
      server.handlers['projects.list'] = () => [project('p1', 'alpha'), project('p2', 'beta')];
      server.handlers['sessions.list'] = (p) => {
        const { place } = p as ListParams;
        return {
          items:
            place.kind === 'project' ? all.filter((s) => s.projectId === place.projectId) : all,
        };
      };
    });
    render(PlacesColumn, { context });
    render(ChatList, { context });
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));

    await userEvent.click(await screen.findByRole('button', { name: /^beta/ }));

    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    expect(screen.getByRole('option').textContent).toContain('beta one');
    expect(app.places.selected).toEqual({ kind: 'project', projectId: 'p2' });
    const last = server.calls('sessions.list').at(-1)!.params as ListParams;
    expect(last.place).toEqual({ kind: 'project', projectId: 'p2' });
  });
});

describe('chat list', () => {
  it.each([[['claude']], [['codex']], [['claude', 'codex']]])(
    'shows provider marks only for a mixed list: %j',
    async (providers) => {
      const items = providers.map((provider, i) =>
        summary(
          provider === 'codex' ? `codex-00000000-0000-4000-8000-00000000000${i}` : `claude-${i}`,
          { title: `chat ${i}` },
        ),
      );
      const { context } = await setup((server) => {
        server.handlers['sessions.list'] = () => ({ items });
      });
      render(ChatList, { context });
      await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(items.length));
      const marks = screen.queryAllByRole('img', { name: /^(Claude|Codex \(ChatGPT\))$/ });
      expect(marks).toHaveLength(providers.length === 2 ? 2 : 0);
    },
  );

  it.each([
    ['claude-a', 'codex-b'],
    ['codex-b', 'claude-a'],
  ])('shows both colored marks for a lone pair with %s active', async (activeId, peerId) => {
    const { context } = await setup((server) => {
      server.handlers['sessions.list'] = () => ({
        items: [summary(activeId, { agentPair: { activeId, peerId } })],
      });
    });
    render(ChatList, { context });
    const row = within(await screen.findByRole('option'));
    expect(row.getByRole('img', { name: 'Claude' }).classList).toContain('text-orange-800');
    expect(row.getByRole('img', { name: 'Codex (ChatGPT)' }).classList).toContain('text-teal-800');
  });

  it('chat list renders 1,000 rows with fewer than 60 DOM rows', async () => {
    const many = Array.from({ length: 1000 }, (_, i) =>
      summary(`s${i}`, { title: `chat ${i}`, lastActivity: 1_000_000 - i }),
    );
    const { context } = await setup((server) => {
      server.handlers['sessions.list'] = () => ({ items: many });
    });
    render(ChatList, { context });
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
    const rows = screen.getAllByRole('option');
    expect(rows.length).toBeLessThan(60);
    expect(rows[0]!.getAttribute('aria-setsize')).toBe('1000');
    expect(rows[0]!.textContent).toContain('chat 0');
  });
});

describe('agents strip', () => {
  it('strip lists needs-you before working', async () => {
    const { context } = await setup((server) => {
      server.handlers['sessions.list'] = (p) => {
        const { place } = p as ListParams;
        if (place.kind === 'running') {
          return {
            items: [
              summary('w1', { status: 'working', title: 'working one', live: true }),
              summary('w2', { status: 'working', title: 'working two', live: true }),
            ],
          };
        }
        if (place.kind === 'needsYou') {
          return { items: [summary('n1', { status: 'needsYou', title: 'needs one', live: true })] };
        }
        // "All chats" starts with every live and external session, then history.
        return {
          items: [
            summary('n1', { status: 'needsYou', title: 'needs one', live: true }),
            summary('i1', { status: 'idle', title: 'idle one', live: true }),
            summary('x1', {
              status: 'idle',
              title: 'external idle',
              external: { kind: 'interactive', status: 'idle' },
            }),
            summary('p1', { status: 'paused', title: 'paused one' }),
            summary('h1', { status: 'history', title: 'history one' }),
          ],
        };
      };
    });
    render(AgentsStrip, { context });
    const strip = await screen.findByRole('list', { name: /running agents/i });
    await waitFor(() => expect(within(strip).getAllByRole('listitem')).toHaveLength(4));
    const titles = within(strip)
      .getAllByRole('listitem')
      .map((li) => li.textContent ?? '');
    expect(titles[0]).toContain('needs one');
    expect(titles[1]).toContain('working one');
    expect(titles[2]).toContain('working two');
    expect(titles[3]).toContain('idle one');
  });

  it('stop all is enabled for an idle Threadgarden chat but not for external sessions only', async () => {
    let items = [summary('i1', { status: 'idle', live: true })];
    const { app, context } = await setup((server) => {
      server.handlers['sessions.list'] = (p) =>
        (p as ListParams).place.kind === 'active' ? { items } : { items: [] };
    });
    render(AgentsStrip, { context });
    const stop = await screen.findByRole('button', { name: /stop all work/i });
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));

    items = [
      summary('x1', {
        status: 'working',
        external: { kind: 'bg', status: 'busy' },
      }),
    ];
    await app.agents.refresh();
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(true));
  });

  it('stop all asks for confirmation then calls work.stopAll', async () => {
    const { server, context } = await setup((server) => {
      server.handlers['sessions.list'] = (p) =>
        (p as ListParams).place.kind === 'running'
          ? { items: [summary('w1', { status: 'working', live: true })] }
          : { items: [] };
      server.handlers['work.stopAll'] = () => ({ stopped: 1 });
    });
    render(AgentsStrip, { context });
    const stop = await screen.findByRole('button', { name: /stop all work/i });
    await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(stop);

    const dialog = await screen.findByRole('alertdialog');
    expect(server.calls('work.stopAll')).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: /stop all work/i }));
    await waitFor(() => expect(server.calls('work.stopAll')).toHaveLength(1));
  });
});

describe('tabs', () => {
  it('a tab’s tooltip names how to close it, and F2 on the active one', async () => {
    const { app, context } = await setup();
    app.tabs.openTab('s1');
    app.tabs.openTab('s2');
    render(TabsBar, { context });
    const tablist = screen.getByRole('tablist');
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(2));
    const [other, active] = within(tablist).getAllByRole('tab') as [HTMLElement, HTMLElement];
    expect(active.title).toMatch(/ · .+ to close · F2 to rename$/);
    expect(other.title).toMatch(/ · .+ to close$/);
    expect(other.title).not.toContain(' ? ');
  });

  it('closing a tab does not call chat.end', async () => {
    const { server, app, context } = await setup();
    app.tabs.openTab('s1');
    app.tabs.openTab('s2');
    app.tabs.openTab('s3');
    render(TabsBar, { context });
    const tablist = screen.getByRole('tablist');
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(3));

    // Middle-click closes.
    const first = within(tablist).getAllByRole('tab')[0]!;
    await fireEvent(first, new MouseEvent('auxclick', { button: 1, bubbles: true }));
    expect(app.tabs.open).toEqual([here('s2'), here('s3')]);

    // Ctrl+W closes the active tab.
    expect(app.tabs.active).toBe(here('s3'));
    await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    expect(app.tabs.open).toEqual([here('s2')]);

    // The close button closes too.
    await userEvent.click(screen.getByRole('button', { name: /close chat s2/i }));
    expect(app.tabs.open).toEqual([]);

    expect(server.calls('chat.end')).toHaveLength(0);
    expect(server.calls('chat.interrupt')).toHaveLength(0);
  });

  it('a right-click on a tab offers close, close others, close to the right and close all', async () => {
    document.body.removeAttribute('style');
    const { server, app, context } = await setup();
    ['s1', 's2', 's3', 's4'].forEach(app.tabs.openTab);
    render(TabsBar, { context });
    const tablist = screen.getByRole('tablist');
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(4));
    const tab = (id: string) =>
      tablist.querySelector<HTMLElement>(`[data-chat-key="${here(id)}"]`)!;
    const menuOn = async (id: string) => {
      await fireEvent.contextMenu(tab(id));
      return screen.findByRole('menu');
    };

    let menu = await menuOn('s4');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((m) => m.textContent?.trim()),
    ).toEqual([
      'Close Ctrl+W',
      'Close others',
      'Close to the right',
      'Split right',
      'Split down',
      'Close all',
    ]);
    // Nothing is to the right of the last tab.
    expect(
      within(menu).getByRole('menuitem', { name: 'Close to the right' }).dataset.disabled,
    ).toBeDefined();

    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Close' }));
    expect(app.tabs.open).toEqual([here('s1'), here('s2'), here('s3')]);

    menu = await menuOn('s2');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Close to the right' }));
    expect(app.tabs.open).toEqual([here('s1'), here('s2')]);

    menu = await menuOn('s2');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Close others' }));
    expect(app.tabs.open).toEqual([here('s2')]);
    expect(app.tabs.active).toBe(here('s2'));

    menu = await menuOn('s2');
    // A lone tab has no others.
    expect(
      within(menu).getByRole('menuitem', { name: 'Close others' }).dataset.disabled,
    ).toBeDefined();
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Close all' }));
    expect(app.tabs.open).toEqual([]);

    expect(server.calls('chat.end')).toHaveLength(0);
  });

  it('a right-click on a tab colours it, and clears the colour', async () => {
    document.body.removeAttribute('style');
    const { app, context } = await setup();
    ['s1', 's2'].forEach(app.tabs.openTab);
    app.tabs.showAnalytics();
    render(TabsBar, { context });
    const tablist = screen.getByRole('tablist');
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(3));
    const tab = (id: string) =>
      tablist.querySelector<HTMLElement>(`[data-drag-tab="${here(id)}"]`)!;
    const menuOn = async (el: HTMLElement) => {
      await fireEvent.contextMenu(el);
      return screen.findByRole('menu');
    };

    let menu = await menuOn(tab('s1'));
    const colors = within(menu).getByRole('group', { name: 'Tab colour' });
    expect(
      within(colors)
        .getAllByRole('menuitemradio')
        .map((c) => c.textContent?.trim()),
    ).toEqual(['No colour', 'Blue', 'Teal', 'Green', 'Violet', 'Rose', 'Amber', 'Cyan', 'Slate']);
    const chosen = (m: HTMLElement) =>
      within(m).getByRole('menuitemradio', { checked: true }).textContent?.trim();
    expect(chosen(menu)).toBe('No colour');
    await userEvent.click(within(colors).getByRole('menuitemradio', { name: 'Teal' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(tab('s1').dataset.tabColor).toBe('teal');
    expect(tab('s2').dataset.tabColor).toBeUndefined();

    menu = await menuOn(tab('s1'));
    expect(chosen(menu)).toBe('Teal');
    await userEvent.click(within(menu).getByRole('menuitemradio', { name: 'No colour' }));
    await waitFor(() => expect(tab('s1').dataset.tabColor).toBeUndefined());

    // Analytics is no chat: no colours.
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    menu = await menuOn(tablist.querySelector<HTMLElement>('[data-drag-tab="analytics"]')!);
    expect(within(menu).queryByRole('menuitemradio')).toBeNull();
  });

  it("the Analytics tab's menu closes the chat tabs and keeps it", async () => {
    document.body.removeAttribute('style');
    const { app, context } = await setup();
    ['s1', 's2'].forEach(app.tabs.openTab);
    app.tabs.showAnalytics();
    render(TabsBar, { context });
    const tablist = screen.getByRole('tablist');
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(3));

    await fireEvent.contextMenu(within(tablist).getByRole('tab', { name: 'Analytics' }));
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Close others' }));
    expect(app.tabs.open).toEqual([]);
    expect(app.tabs.analyticsShown).toBe(true);
  });
});

describe('restored tabs', () => {
  it('open one chat at launch, label the rest from summaries', async () => {
    const { server, app, context } = await setup((server) => {
      server.handlers['uiState.get'] = (p) =>
        (p as { key: string }).key === 'tabs'
          ? { value: { open: ['t1', 't2', 't3'], active: 't3' } }
          : { value: null };
      server.handlers['sessions.summaries'] = (p) => ({
        items: (p as { sessionIds: string[] }).sessionIds.map((id) =>
          summary(id, { title: `Restored ${id}` }),
        ),
      });
    });
    await app.tabs.restore();
    render(TabsBar, { context });
    const tablist = screen.getByRole('tablist');
    await waitFor(() => expect(within(tablist).getByText('Restored t1')).toBeTruthy());
    expect(within(tablist).getByText('Restored t2')).toBeTruthy();
    expect(server.calls('chat.open').map((c) => c.params)).toEqual([
      { sessionId: 't3', tail: expect.any(Number) },
    ]);
    await userEvent.click(within(tablist).getByText('Restored t1'));
    await waitFor(() => expect(server.calls('chat.open')).toHaveLength(2));
    expect(server.calls('chat.open')[1]!.params).toMatchObject({ sessionId: 't1' });
  });
});

describe('status icon', () => {
  it('unknown status renders neutral icon with raw tooltip', () => {
    render(StatusIcon, { props: { status: 'unknown', raw: 'hibernating' } });
    const icon = screen.getByRole('img');
    expect(icon.getAttribute('data-status')).toBe('unknown');
    expect(icon.getAttribute('title')).toContain('hibernating');
    expect(icon.getAttribute('aria-label')).toContain('hibernating');
  });

  it('a status value from a newer service also renders as unknown', () => {
    render(StatusIcon, { props: { status: 'teleporting' } });
    const icon = screen.getByRole('img');
    expect(icon.getAttribute('data-status')).toBe('unknown');
    expect(icon.getAttribute('title')).toContain('teleporting');
  });

  it('history has no icon', () => {
    const { container } = render(StatusIcon, { props: { status: 'history' } });
    expect(screen.queryByRole('img')).toBeNull();
    expect(container.querySelector('[data-status="history"]')).not.toBeNull();
  });
});

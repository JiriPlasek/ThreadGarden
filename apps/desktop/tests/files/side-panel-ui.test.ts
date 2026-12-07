import { fireEvent, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COLUMNS_SAVE_DELAY_MS, SIDE_PANEL_KEY } from '../../src/lib/state/settings.svelte';
import { openPanel, renderChat } from './chat-harness';
import { resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const edge = () => screen.getByRole('separator', { name: 'Resize the side panel' });
const body = () => document.querySelector<HTMLElement>('[data-chat-body]')!;
const shownWidth = () => body().style.getPropertyValue('--side-panel-w');

/** jsdom lays nothing out: the chat body reports this width. */
const bodyWidth = (px: number) =>
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-chat-body') ? px : 0;
  });

beforeEach(() => {
  resetFakes();
  window.innerWidth = 1600;
});
afterEach(() => vi.restoreAllMocks());

describe("the side panel's edge", () => {
  it('drags from 240 px to half the window, and is remembered', async () => {
    const { server, app } = await renderChat();
    // Activity, docked at its default width.
    expect(screen.getByRole('region', { name: 'Activity' })).toBeTruthy();
    expect(edge().getAttribute('aria-valuenow')).toBe('306');
    expect(edge().getAttribute('aria-valuemin')).toBe('240');
    expect(edge().getAttribute('aria-valuemax')).toBe('800');
    expect(shownWidth()).toBe('306px');

    // Dragging the edge left widens the panel.
    await fireEvent.pointerDown(edge(), { button: 0, clientX: 1000, pointerId: 1 });
    await fireEvent.pointerMove(edge(), { clientX: 900, pointerId: 1 });
    expect(edge().getAttribute('aria-valuenow')).toBe('406');
    expect(shownWidth()).toBe('406px');
    await fireEvent.pointerMove(edge(), { clientX: 100, pointerId: 1 });
    expect(edge().getAttribute('aria-valuenow')).toBe('800');
    await fireEvent.pointerMove(edge(), { clientX: 1400, pointerId: 1 });
    expect(edge().getAttribute('aria-valuenow')).toBe('240');
    await fireEvent.pointerUp(edge(), { clientX: 1400, pointerId: 1 });
    expect(app.settings.sidePanelWidth).toBe(240);

    await new Promise((r) => setTimeout(r, COLUMNS_SAVE_DELAY_MS + 50));
    const saved = server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === SIDE_PANEL_KEY);
    expect(saved.at(-1)!.params).toEqual({ key: SIDE_PANEL_KEY, value: 240 });
  });

  it('moves with the keyboard, and a double-click puts it back', async () => {
    const { app } = await renderChat();
    edge().focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(edge().getAttribute('aria-valuenow')).toBe('338');
    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
    expect(edge().getAttribute('aria-valuenow')).toBe('274');
    await userEvent.keyboard('{End}');
    expect(edge().getAttribute('aria-valuenow')).toBe('800');
    await userEvent.keyboard('{Home}');
    expect(edge().getAttribute('aria-valuenow')).toBe('240');

    await fireEvent.dblClick(edge());
    expect(app.settings.sidePanelWidth).toBeNull();
    expect(edge().getAttribute('aria-valuenow')).toBe('306');
  });

  it('the Files panel shares the width', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app } = await renderChat({ stored: { [SIDE_PANEL_KEY]: 420 } });
    await waitFor(() => expect(app.settings.sidePanelWidth).toBe(420));
    await openPanel(user);
    expect(edge().getAttribute('aria-valuenow')).toBe('420');
    expect(shownWidth()).toBe('420px');
  });

  it('beside the chat, leaves the chat its minimum width', async () => {
    bodyWidth(1000);
    const { app } = await renderChat({ stored: { [SIDE_PANEL_KEY]: 790 } });
    await waitFor(() => expect(app.settings.sidePanelWidth).toBe(790));
    // 1000 px of chat body: the chat keeps 360 px to read.
    await waitFor(() => expect(edge().getAttribute('aria-valuemax')).toBe('640'));
    expect(edge().getAttribute('aria-valuenow')).toBe('640');
    expect(app.settings.sidePanelWidth).toBe(790);
  });

  it('with groups side by side, the panel narrows to leave them their minimum, and is the drawer below it', async () => {
    bodyWidth(1000);
    const { app, workspace } = await renderChat();
    const file = workspace.open({ kind: 'file', path: 'README.md' });
    workspace.splitTab(file, 'right');
    // Two groups need 560 px: beside them a 306 px panel fits.
    await waitFor(() => expect(screen.getAllByRole('tabpanel')).toHaveLength(2));
    expect(screen.getByRole('region', { name: 'Activity' }).dataset.overlay).toBeUndefined();
    // Wider than fits: it shows at what is left, still docked.
    app.settings.setSidePanelWidth(500);
    await waitFor(() => expect(edge().getAttribute('aria-valuenow')).toBe('440'));
    expect(screen.getByRole('region', { name: 'Activity' }).dataset.overlay).toBeUndefined();
  });

  it('a chat of 790 px docks the panel, and splitting its tabs makes it the drawer', async () => {
    bodyWidth(790);
    const { workspace } = await renderChat();
    expect(screen.getByRole('region', { name: 'Activity' }).dataset.overlay).toBeUndefined();
    const file = workspace.open({ kind: 'file', path: 'README.md' });
    workspace.splitTab(file, 'right');
    // Two groups need 560 px, and the narrowest panel 240: more than 790.
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Activity' })).toBeNull());
  });

  it('a drawer over a narrow chat drags too, within the chat', async () => {
    bodyWidth(590);
    await renderChat();
    await userEvent.click(screen.getByRole('button', { name: 'Activity panel' }));
    const activity = await screen.findByRole('region', { name: 'Activity' });
    expect(activity.dataset.overlay).toBe('true');
    expect(edge().getAttribute('aria-valuemax')).toBe('531');
    await fireEvent.pointerDown(edge(), { button: 0, clientX: 300, pointerId: 1 });
    await fireEvent.pointerMove(edge(), { clientX: 200, pointerId: 1 });
    expect(edge().getAttribute('aria-valuenow')).toBe('406');
    expect(shownWidth()).toBe('406px');
  });

  it('has no edge while no panel shows', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat();
    await user.click(screen.getByRole('button', { name: 'Activity panel' }));
    expect(screen.queryByRole('region', { name: 'Activity' })).toBeNull();
    expect(screen.queryByRole('separator', { name: 'Resize the side panel' })).toBeNull();
  });
});

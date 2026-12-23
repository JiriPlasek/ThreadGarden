import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import type { BarItemId } from '../../src/lib/bar/items';
import { LOCAL, setup, setupTwoMachines, summary } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';
import { bar, chips, fakeLayout, load, PX, reports, sides } from './helpers';

/**
 * Arranging the bottom bar with the mouse (bottom bar design, "Dragging").
 * Every item is 100 px wide. With Machines and Agent counts on the left of a
 * bar of 1000 px, and Stop all work on the right, the free space is 200 to 900
 * and its middle 550.
 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const calm = load(48, 12, 61);

const pointer = (target: EventTarget, type: string, x: number, over: PointerEventInit = {}) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: 700,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      pointerId: 7,
      pointerType: 'mouse',
      ...over,
    }),
  );
/** The frame a drag waits for before it looks where the pointer is. */
const frame = async (): Promise<void> => {
  await new Promise((done) => requestAnimationFrame(done));
  await tick();
};
const moveTo = async (x: number): Promise<void> => {
  pointer(window, 'pointermove', x);
  await frame();
};
/** Presses `el` at `x` and drags to `to`. */
const drag = async (el: Element, x: number, to: number): Promise<void> => {
  pointer(el, 'pointerdown', x);
  await moveTo(to);
};
const release = async (x: number): Promise<void> => {
  pointer(window, 'pointerup', x);
  await tick();
};
const item = (id: BarItemId): HTMLElement =>
  bar().querySelector<HTMLElement>(`[data-bar-item="${id}"]`)!;
const ghost = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-drag-ghost]');
const stored = (server: FakeServer): unknown[] =>
  server.calls('uiState.set').map((c) => (c.params as { value: unknown }).value);

/** Machines and Agent counts on the left, Stop all work on the right. */
const shown = async (room = 1000) => {
  fakeLayout(room);
  const env = await setup(reports(calm));
  env.app.bottomBar.show('agentCounts');
  await waitFor(() => expect(stored(env.server)).toHaveLength(1));
  env.server.sent.length = 0;
  render(BottomBar, { context: env.context });
  await waitFor(() => expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']));
  return env;
};

describe('dragging an item along the bar', () => {
  it('moves an item past a neighbour once the pointer passes its middle', async () => {
    await shown();
    await drag(chips()[0]!, 50, 140);
    expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
    await moveTo(160);
    expect(sides()).toEqual(['agentCounts', 'machines', '|', 'stopAll']);
    // Agent counts stands at 0 to 100 now.
    await moveTo(60);
    expect(sides()).toEqual(['agentCounts', 'machines', '|', 'stopAll']);
    await moveTo(40);
    expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
  });

  it('crosses to the other side at the middle of the free space, and back', async () => {
    await shown();
    await drag(item('agentCounts').firstElementChild!, 150, 540);
    expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
    await moveTo(560);
    expect(sides()).toEqual(['machines', '|', 'agentCounts', 'stopAll']);
    await moveTo(960);
    expect(sides()).toEqual(['machines', '|', 'stopAll', 'agentCounts']);
    // The free space is 100 to 800 now: its middle is 450.
    await moveTo(460);
    expect(sides()).toEqual(['machines', '|', 'agentCounts', 'stopAll']);
    await moveTo(440);
    expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
  });

  it('without free space, crosses at the border', async () => {
    await shown(3 * PX.item);
    await drag(item('agentCounts').firstElementChild!, 150, 199);
    expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
    await moveTo(201);
    expect(sides()).toEqual(['machines', '|', 'agentCounts', 'stopAll']);
  });

  it('stores once, when let go', async () => {
    const env = await shown();
    await drag(chips()[0]!, 50, 160);
    await moveTo(700);
    expect(stored(env.server)).toEqual([]);
    await release(700);
    expect(sides()).toEqual(['agentCounts', '|', 'machines', 'stopAll']);
    await waitFor(() => expect(stored(env.server)).toHaveLength(1));
    expect(stored(env.server)[0]).toMatchObject({
      left: ['agentCounts'],
      right: ['updates', 'processes', 'limits', 'machines', 'stopAll'],
    });
    expect(env.app.bottomBar.setup.left).toEqual(['agentCounts']);
  });

  it('counts where it is let go, not where the last frame saw it', async () => {
    const env = await shown();
    await drag(chips()[0]!, 50, 70);
    await release(960);
    expect(sides()).toEqual(['agentCounts', '|', 'stopAll', 'machines']);
    expect(env.app.bottomBar.setup.right.at(-1)).toBe('machines');
  });

  it('changes and stores nothing when let go where it stood', async () => {
    const env = await shown();
    // Updates, Processes and Limits stand behind it, with nothing to show.
    env.app.bottomBar.place('stopAll', 'right', 'updates');
    await waitFor(() => expect(stored(env.server)).toHaveLength(1));
    const before = env.app.bottomBar.setup;
    await drag(item('stopAll').firstElementChild!, 950, 980);
    await release(980);
    expect(env.app.bottomBar.setup).toBe(before);
    expect(stored(env.server)).toHaveLength(1);
  });

  it('takes all machines along from any chip', async () => {
    fakeLayout(1000);
    const env = await setupTwoMachines({
      configure: reports(calm),
      configureRemote: reports(load(91, 37, 52)),
    });
    env.app.bottomBar.show('agentCounts');
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(2));
    await drag(chips()[1]!, 80, 160);
    expect(sides()).toEqual(['agentCounts', 'machines', '|', 'stopAll']);
    expect(chips().map((c) => c.closest('[data-bar-item]'))).toEqual([
      item('machines'),
      item('machines'),
    ]);
  });

  it('leaves a press by touch, or with another button, alone', async () => {
    await shown();
    for (const other of [{ pointerType: 'touch' }, { button: 2, buttons: 2 }]) {
      pointer(chips()[0]!, 'pointerdown', 50, other);
      pointer(window, 'pointermove', 160, other);
      await frame();
      pointer(window, 'pointerup', 160, other);
      expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
    }
  });

  it('shows its name beside the pointer while it is dragged', async () => {
    await shown();
    expect(ghost()).toBeNull();
    await drag(chips()[0]!, 50, 160);
    expect(ghost()!.textContent?.trim()).toBe('Machines');
    expect(ghost()!.style.transform).toBe('translate3d(172px, 710px, 0)');
    expect(item('machines').dataset.dragged).toBeDefined();
    await moveTo(300);
    expect(ghost()!.style.transform).toBe('translate3d(312px, 710px, 0)');
    await release(300);
    expect(ghost()).toBeNull();
    expect(item('machines').dataset.dragged).toBeUndefined();
  });

  it('shows it left of the pointer near the right edge of the window', async () => {
    await shown();
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(80);
    await drag(chips()[0]!, 50, window.innerWidth - 50);
    expect(ghost()!.style.transform).toBe(`translate3d(${window.innerWidth - 142}px, 710px, 0)`);
  });

  it('what gave way is no place to go', async () => {
    // Room for the machine, one item in short and "⋯": Agent counts went there.
    fakeLayout(PX.machine + PX.short + PX.more);
    const env = await setup(reports(calm));
    env.app.bottomBar.show('agentCounts');
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(sides()).toEqual(['machines', '|', 'stopAll']));
    // It lies unseen at the left end, where the pointer passes its middle.
    await drag(chips()[0]!, 10, 40);
    await release(40);
    expect(env.app.bottomBar.setup.left).toEqual(['machines', 'agentCounts']);
  });

  it('lets no menu open over it, nor an image drag itself', async () => {
    await shown();
    const asks = (type: string) =>
      chips()[0]!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    // Not prevented, as nothing is pressed.
    expect(asks('dragstart')).toBe(true);
    await drag(chips()[0]!, 50, 160);
    expect(asks('dragstart')).toBe(false);
    asks('contextmenu');
    await tick();
    expect(screen.queryByRole('menu')).toBeNull();
    await release(160);
    asks('contextmenu');
    expect(await screen.findByRole('menu')).toBeTruthy();
  });
});

describe('a drag that is called off', () => {
  const escape = () =>
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

  it('Escape, a cancelled pointer and a lost focus put it back', async () => {
    const env = await shown();
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    const endings: Record<string, () => void> = {
      Escape: () => document.body.dispatchEvent(escape()),
      'a cancelled pointer': () => pointer(window, 'pointercancel', 700),
      'a lost capture': () =>
        document.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 7 })),
      'a lost focus': () => window.dispatchEvent(new Event('blur')),
    };
    for (const [name, end] of Object.entries(endings)) {
      await drag(chips()[0]!, 50, 700);
      expect(sides(), name).toEqual(['agentCounts', '|', 'machines', 'stopAll']);
      end();
      await tick();
      expect(sides(), name).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
      // Its release, once it comes, moves nothing any more.
      await release(960);
      expect(sides(), name).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
      expect(ghost(), name).toBeNull();
    }
    window.removeEventListener('keydown', heard);
    // Escape goes no further: it would stop a turn.
    expect(heard).not.toHaveBeenCalled();
    expect(stored(env.server)).toEqual([]);
  });

  it('leaves Escape to others while nothing is dragged', async () => {
    await shown();
    pointer(chips()[0]!, 'pointerdown', 50);
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    document.body.dispatchEvent(escape());
    window.removeEventListener('keydown', heard);
    expect(heard).toHaveBeenCalledOnce();
  });

  it('ends when the bar goes', async () => {
    const env = await shown();
    await drag(chips()[0]!, 50, 700);
    cleanup();
    expect(env.app.bottomBar.shown).toBe(env.app.bottomBar.setup);
    expect(document.documentElement.dataset.itemDragging).toBeUndefined();
  });
});

describe('a drag and a click', () => {
  it('a press of 5 px or less is a click, a drag never clicks', async () => {
    const env = await shown();
    const chip = chips()[0]!;
    await drag(chip, 50, 55);
    await release(55);
    expect(ghost()).toBeNull();
    chip.click();
    expect(env.app.interaction.settingsMachine).toBe(LOCAL);

    env.app.interaction.settingsMachine = null;
    await drag(chip, 50, 56);
    expect(ghost()).not.toBeNull();
    pointer(window, 'pointerup', 56);
    chip.click();
    expect(env.app.interaction.settingsMachine).toBeNull();
  });

  it('let go outside the window stays where it is shown', async () => {
    const env = await shown();
    await drag(chips()[0]!, 50, 700);
    // The bar is the window's last 32 px: a drag along it easily ends below the window.
    pointer(window, 'pointerup', 700, { clientY: 900 });
    await tick();
    expect(sides()).toEqual(['agentCounts', '|', 'machines', 'stopAll']);
    await waitFor(() => expect(stored(env.server)).toHaveLength(1));
  });

  it('a release nobody heard puts it back, and the next click works', async () => {
    const env = await shown();
    await drag(chips()[0]!, 50, 700);
    // The first the page hears of it: a move without a button held.
    pointer(window, 'pointermove', 400, { buttons: 0 });
    await frame();
    expect(sides()).toEqual(['machines', 'agentCounts', '|', 'stopAll']);
    expect(ghost()).toBeNull();
    chips()[0]!.click();
    expect(env.app.interaction.settingsMachine).toBe(LOCAL);
  });
});

describe('Running agents', () => {
  /** Two running chats; Machines and Running agents on the left, Stop all work on the right. */
  const withAgents = async () => {
    fakeLayout(1000);
    const env = await setup((server) => {
      reports(calm)(server);
      server.handlers['sessions.list'] = () => ({
        items: ['one', 'two'].map((id) =>
          summary(id, { status: 'working', title: id, live: true }),
        ),
      });
    });
    env.app.bottomBar.show('agents');
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(sides()).toEqual(['machines', 'agents', '|', 'stopAll']));
    const list = await screen.findByRole('list', { name: 'Running agents' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2));
    return { ...env, list };
  };
  const grip = () => screen.getByRole('button', { name: 'Move Running agents' });

  it('a drag on an agent chip moves the chip, the grip moves the item', async () => {
    const { list } = await withAgents();
    const chip = within(list).getAllByRole('listitem')[0]!;
    pointer(chip, 'pointerdown', 150);
    pointer(chip, 'pointermove', 40);
    await frame();
    expect(chip.dataset.moving).toBeDefined();
    expect(sides()).toEqual(['machines', 'agents', '|', 'stopAll']);
    expect(ghost()).toBeNull();
    pointer(chip, 'pointerup', 40);

    await drag(grip(), 105, 40);
    expect(sides()).toEqual(['agents', 'machines', '|', 'stopAll']);
    expect(ghost()!.textContent?.trim()).toBe('Running agents');
    await release(40);
  });

  it('← and → on the grip move it past what is seen, and the focus stays there', async () => {
    const env = await withAgents();
    grip().focus();
    const press = async (key: string) => {
      await fireEvent.keyDown(document.activeElement!, { key });
      await tick();
      expect(document.activeElement).toBe(grip());
    };
    await press('ArrowRight');
    // Past the free space, and before the only one there that shows anything.
    expect(sides()).toEqual(['machines', '|', 'agents', 'stopAll']);
    await press('ArrowRight');
    expect(sides()).toEqual(['machines', '|', 'stopAll', 'agents']);
    await press('ArrowRight');
    expect(sides()).toEqual(['machines', '|', 'stopAll', 'agents']);
    for (let i = 0; i < 4; i++) await press('ArrowLeft');
    expect(sides()).toEqual(['agents', 'machines', '|', 'stopAll']);
    expect(env.app.bottomBar.setup.left).toEqual(['agents', 'machines']);
  });
});

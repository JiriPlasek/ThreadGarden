/**
 * Reads how wide everything on the bottom bar is, in full and in short, for
 * `fitBar`. What gave way is still laid out, unseen (`data-folded`). While it
 * reads, nothing on the bar is cut (`data-measuring`); all is put back before
 * the browser paints.
 *
 * What it looks for: items are `[data-bar-item]` right under the bar (one with
 * nothing in it isn't there), a machine's chip is `[data-bar-machine]`, with
 * `data-hot` while a figure is high, a figure written out for that is
 * `[data-high]`, and `[data-probe]` are samples of what may not be on show.
 */
import type { BarWidths } from './fit';
import type { BarItemId } from './items';

/** Running agents scrolls in whatever room is left, so it asks for no more than this (px). */
export const AGENTS_PX = 150;

const width = (el: Element | null): number => el?.getBoundingClientRect().width ?? 0;
const px = (length: string): number => parseFloat(length) || 0;
const sum = (ns: readonly number[]): number => ns.reduce((a, b) => a + b, 0);

/** Null while the bar has no width (its window is minimised): there is nothing to go by. */
export const measureBar = (footer: HTMLElement): BarWidths | null => {
  const style = getComputedStyle(footer);
  const room = width(footer) - px(style.paddingLeft) - px(style.paddingRight);
  if (room <= 0) return null;

  const roots = [...footer.querySelectorAll<HTMLElement>(':scope > [data-bar-item]')].filter(
    (el) => el.childElementCount > 0,
  );
  const group = roots.find((el) => el.dataset.barItem === 'machines');
  const items = roots.filter((el) => el !== group);
  // Cut to its share rather than laid out at full length: that would lose how far it is scrolled.
  const agents = items.find((el) => el.dataset.barItem === 'agents');
  const probe = (name: string): number => width(footer.querySelector(`[data-probe="${name}"]`));

  const wasShort = footer.hasAttribute('data-short');
  footer.setAttribute('data-measuring', '');
  if (agents) agents.style.maxWidth = `${AGENTS_PX}px`;
  try {
    footer.removeAttribute('data-short');
    const full = items.map(width);
    const machines = [...(group?.querySelectorAll<HTMLElement>('[data-bar-machine]') ?? [])].map(
      (chip) => {
        const high = sum([...chip.querySelectorAll('[data-high]')].map(width));
        return { width: width(chip) - high, high, hot: chip.hasAttribute('data-hot') };
      },
    );
    footer.setAttribute('data-short', '');
    const short = items.map(width);
    return {
      room,
      gap: px(style.columnGap),
      items: items.map((el, i) => ({
        id: el.dataset.barItem as BarItemId,
        full: full[i]!,
        short: short[i]!,
      })),
      machines,
      machineGap: group ? px(getComputedStyle(group).columnGap) : 0,
      plus: probe('plus'),
      plusHigh: probe('plusHigh'),
      high: probe('high'),
      more: probe('more'),
    };
  } finally {
    footer.toggleAttribute('data-short', wasShort);
    footer.removeAttribute('data-measuring');
    agents?.style.removeProperty('max-width');
  }
};

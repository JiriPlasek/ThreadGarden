import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENTS_PX, measureBar } from '../../src/lib/bar/measure';

/**
 * jsdom lays nothing out, so every element here says how wide it is: `data-w`,
 * and `data-s` in the bar's short form. A `max-width` holds as in a browser.
 */
const layOut = (html: string): HTMLElement => {
  document.body.innerHTML = html;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const short = this.closest('footer')?.hasAttribute('data-short') && this.dataset.s;
    const width = Number((short ? this.dataset.s : this.dataset.w) ?? 0);
    return { width: Math.min(width, parseFloat(this.style.maxWidth) || Infinity) } as DOMRect;
  });
  return document.querySelector('footer')!;
};

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const PROBES = `<div>
  <span data-probe="plus" data-w="22"></span><span data-probe="plusHigh" data-w="41"></span>
  <span data-probe="high" data-w="33"></span><span data-probe="more" data-w="24"></span>
</div>`;

const BAR = `<footer data-w="900" style="padding: 0 4px 0 8px; column-gap: 5px">
  <div data-bar-item="machines" data-w="999" style="column-gap: 2px">
    <button data-bar-machine="a" data-w="60"></button>
    <button data-bar-machine="b" data-hot data-w="93"><span data-high data-w="33"></span></button>
    <button data-bar-machine="c" data-folded data-w="60"></button>
  </div>
  <div data-bar-space data-w="10"></div>
  <div data-bar-item="processes" data-w="90" data-s="30"><button></button></div>
  <div data-bar-item="updates" data-w="0"></div>
  <div data-bar-item="stopAll" data-w="110" data-s="28"><button></button></div>
  ${PROBES}
</footer>`;

describe('measuring the bottom bar', () => {
  it('reads every item in full and in short, with the machines apart', () => {
    expect(measureBar(layOut(BAR))).toEqual({
      room: 888,
      gap: 5,
      items: [
        { id: 'processes', full: 90, short: 30 },
        { id: 'stopAll', full: 110, short: 28 },
      ],
      // The figure written out for being high is counted by itself.
      machines: [
        { width: 60, high: 0, hot: false },
        { width: 60, high: 33, hot: true },
        { width: 60, high: 0, hot: false },
      ],
      machineGap: 2,
      plus: 22,
      plusHigh: 41,
      high: 33,
      more: 24,
    });
  });

  it('leaves the bar as it found it', () => {
    const footer = layOut(BAR);
    const before = footer.outerHTML;
    measureBar(footer);
    expect(footer.outerHTML).toBe(before);
    footer.setAttribute('data-short', '');
    const short = footer.outerHTML;
    expect(measureBar(footer)?.items[0]).toEqual({ id: 'processes', full: 90, short: 30 });
    expect(footer.outerHTML).toBe(short);
  });

  it('counts Running agents as at most 150 px', () => {
    const agents = (w: number) =>
      measureBar(
        layOut(`<footer data-w="900">
          <div data-bar-item="agents" data-w="${w}"><ul></ul></div>${PROBES}</footer>`),
      )?.items;
    expect(AGENTS_PX).toBe(150);
    expect(agents(600)).toEqual([{ id: 'agents', full: 150, short: 150 }]);
    expect(agents(80)).toEqual([{ id: 'agents', full: 80, short: 80 }]);
  });

  it('has no widths while the bar has none', () => {
    expect(measureBar(layOut(BAR.replace('data-w="900"', 'data-w="0"')))).toBeNull();
  });
});

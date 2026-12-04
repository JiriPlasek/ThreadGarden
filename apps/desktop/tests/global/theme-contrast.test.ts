/**
 * WCAG AA for every appearance combination (spec v1.3 §6), computed from the
 * real stylesheets: the token blocks of layout.css and themes.css are
 * cascaded for <html> with each theme × style × accent, then every text pair
 * the UI draws and the primary button are checked for 4.5:1.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ACCENTS, DARK_STYLES, LIGHT_STYLES } from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { isNamedStyle } from '../../src/lib/appearance';
import {
  contrastRatio,
  gamutExcess,
  oklab,
  over,
  parseColor,
  type Rgba,
} from '../../src/lib/color';
import { CODE_PALETTES } from '../../src/lib/code-themes';
import { EDITOR_DARK, EDITOR_LIGHT } from '../../src/lib/editor/palette';

// In the order the build has them: layout.css imports themes.css at its top.
const css = ['themes.css', 'layout.css']
  .map((f) => readFileSync(resolve(process.cwd(), 'src/routes', f), 'utf8'))
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

/** Splits on commas outside parentheses. */
const splitList = (s: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (s[i] === ',' && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(s.slice(start).trim());
  return out.filter(Boolean);
};

/** Specificity (attributes and pseudo-classes only: all these selectors use) as one number. */
const specificity = (selector: string): number => {
  let n = 0;
  let rest = selector;
  for (const fn of ['is', 'not', 'where'] as const) {
    rest = rest.replace(
      new RegExp(`:${fn}\\(((?:[^()]|\\([^()]*\\))*)\\)`, 'g'),
      (_, inner: string) => {
        if (fn !== 'where') n += Math.max(...splitList(inner).map(specificity));
        return '';
      },
    );
  }
  n += (rest.match(/\[/g) ?? []).length + (rest.match(/:root/g) ?? []).length;
  return n;
};

type Block = { selectors: string[]; decls: [string, string][]; order: number };

const blocks: Block[] = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((m, order) => {
    // Drop at-statements (`@import …;`) that precede the selector.
    const selector = m[1]!.split(';').pop()!.trim();
    const decls = m[2]!
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d.startsWith('--'))
      .map((d): [string, string] => {
        const i = d.indexOf(':');
        return [d.slice(0, i).trim(), d.slice(i + 1).trim()];
      });
    return { selectors: selector.startsWith('@') ? [] : splitList(selector), decls, order };
  })
  .filter((b) => b.selectors.length > 0 && b.decls.length > 0);

const root = document.documentElement;

/** The custom properties <html> ends up with for these attributes. */
const tokensFor = (attrs: Record<string, string>): Map<string, string> => {
  for (const [k, v] of Object.entries(attrs)) root.setAttribute(k, v);
  const applied: { spec: number; order: number; decls: [string, string][] }[] = [];
  for (const b of blocks) {
    const specs = b.selectors.filter((s) => root.matches(s)).map(specificity);
    if (specs.length > 0)
      applied.push({ spec: Math.max(...specs), order: b.order, decls: b.decls });
  }
  applied.sort((x, y) => x.spec - y.spec || x.order - y.order);
  const tokens = new Map<string, string>();
  for (const a of applied) for (const [k, v] of a.decls) tokens.set(k, v);
  return tokens;
};

/**
 * A text colour and the layers it sits on, top first: tokens (`--x`) or CSS
 * colours, the last one opaque. `--a | --b` is `--a` in the light theme and
 * `--b` in the dark one (the components' `dark:` shades).
 */
type Pair = [text: string, ...on: string[]];

/** Tailwind's `/N` opacity: the colour token at N%, over what is beneath. */
const tint = (token: string, percent: number): string =>
  `color-mix(in oklab, var(${token}) ${percent}%, transparent)`;

/** Pairs every look draws. */
const TEXT_PAIRS: Pair[] = [
  ['--foreground', '--background'],
  ['--card-foreground', '--card'],
  ['--popover-foreground', '--popover'],
  ['--secondary-foreground', '--secondary'],
  ['--accent-foreground', '--accent'],
  ['--muted-foreground', '--background'],
  ['--muted-foreground', '--card'],
  ['--muted-foreground', '--muted'],
  // Timestamps and previews in a selected list row.
  ['--muted-foreground', '--accent'],
  // The primary button.
  ['--primary-foreground', '--primary'],
  // The places column (and the phone's lists) sit on the sidebar surface.
  ['--sidebar-foreground', '--sidebar'],
  ['--muted-foreground', '--sidebar'],
  ['--sidebar-accent-foreground', '--sidebar-accent'],
  ['--muted-foreground', '--sidebar-accent'],
  // The chat list column.
  ['--foreground', '--list'],
  ['--muted-foreground', '--list'],
  // The tab bar and the running agents bar: tab titles, icons, chips, the usage chip.
  ['--bar-foreground', '--bar', '--background'],
  ['--bar-muted-foreground', '--bar', '--background'],
  ['--bar-accent-foreground', '--bar-accent', '--bar', '--background'],
  ['--bar-muted-foreground', '--bar-accent', '--bar', '--background'],
  // A hovered tab lets the chat's background through; the open tab is the chat's background.
  ['--foreground', tint('--background', 60), '--bar', '--background'],
  ['--bar-muted-foreground', '--background'],
  // A machine's name on a running agent: the chip's text on the page's muted grey.
  ['--bar-foreground', '--muted'],
  ['--bar-accent-foreground', '--muted'],
];

/**
 * Status, diff and link text (named themes: the built-in styles keep Tailwind's
 * colours as they were, see "built-in styles keep today's look").
 */
const STATUS_PAIRS: Pair[] = [
  ['--link', '--background'],
  // Waiting chats in the list, a usage warning in the bar.
  ['--needs-you-700 | --needs-you-400', '--background'],
  ['--needs-you-700 | --needs-you-400', '--list'],
  ['--needs-you-700 | --needs-you-400', '--accent'],
  ['--needs-you-700 | --needs-you-400', '--bar', '--background'],
  // The needs-you count badge, a request card and its button.
  ['--needs-you-800 | --needs-you-300', tint('--needs-you-500', 20), '--sidebar'],
  ['--needs-you-900 | --needs-you-200', tint('--needs-you-500', 5), '--background'],
  ['--needs-you-900 | --needs-you-200', tint('--needs-you-500', 15), '--background'],
  ['--needs-you-950', '--needs-you-500'],
  // "N running" badges in the bars, the list and the places column.
  ['--working-800 | --working-300', tint('--working-500', 15), '--bar', '--background'],
  ['--working-800 | --working-300', tint('--working-500', 15), '--list'],
  ['--working-700 | --working-300', tint('--working-500', 15), '--sidebar'],
  // Diff counts (on a tool row and a diff's header) and added lines.
  ['--success-700 | --success-400', '--background'],
  ['--success-700 | --success-400', tint('--muted', 50), '--background'],
  ['--success-950 | --success-100', tint('--success-500', 12), '--background'],
  // Errors (a machine, usage), removed lines.
  ['--danger-700 | --danger-400', '--background'],
  ['--danger-700 | --danger-400', '--sidebar'],
  ['--danger-700 | --danger-400', '--bar', '--background'],
  ['--danger-700 | --danger-400', tint('--muted', 50), '--background'],
  ['--danger-950 | --danger-100', tint('--danger-500', 12), '--background'],
  // "Your turn" in the list, also on the selected row.
  ['--your-turn-600 | --your-turn-400', '--list'],
  ['--your-turn-600 | --your-turn-400', '--accent'],
];
const AA = 4.5;

const combos = [
  ...LIGHT_STYLES.map((style) => ({ theme: 'light', attr: 'data-light-style', style })),
  ...DARK_STYLES.map((style) => ({ theme: 'dark', attr: 'data-dark-style', style })),
].flatMap((c) => ACCENTS.map((accent) => ({ ...c, accent })));
type Combo = (typeof combos)[number];

const attrsOf = (c: Combo) => ({
  'data-theme': c.theme,
  [c.attr]: c.style,
  'data-accent': c.accent,
});

/** Resolves colours with these tokens: `--x` or any CSS colour. */
const colorsWith = (tokens: Map<string, string>) => (v: string) =>
  parseColor(v.startsWith('--') ? `var(${v})` : v, (n) => tokens.get(n));

/** The opaque colour of layers, top first. */
const flatten = (color: (v: string) => Rgba, layers: string[]): Rgba =>
  layers.slice(0, -1).reduceRight((below, top) => over(color(top), below), color(layers.at(-1)!));

const measure = (c: Combo, pairs: Pair[] = TEXT_PAIRS) => {
  const color = colorsWith(tokensFor(attrsOf(c)));
  return pairs.map(([text, ...on]) => {
    const [light = text, dark = light] = text.split('|').map((t) => t.trim());
    return {
      pair: `${text} on ${on.join(' over ')}`,
      ratio:
        Math.round(
          contrastRatio(color(c.theme === 'light' ? light : dark), flatten(color, on)) * 100,
        ) / 100,
    };
  });
};

/** Every colour token layout.css sets for the light theme: a named theme sets them all. */
const COLOUR_TOKENS = [...tokensFor({ 'data-theme': 'light' }).keys()].filter(
  (k) => k !== '--radius',
);
root.removeAttribute('data-theme');

const named = combos.filter((c) => isNamedStyle(c.style) && c.accent === 'graphite');

/** The token names the rules naming this style declare (its own block and the shared named-theme rule). */
const declaredFor = (style: string): Set<string> =>
  new Set(
    blocks
      .filter((b) => b.selectors.some((s) => s.includes(`='${style}']`)))
      .flatMap((b) => b.decls.map(([k]) => k)),
  );

const reset = () => {
  for (const a of ['data-theme', 'data-light-style', 'data-dark-style', 'data-accent'])
    root.removeAttribute(a);
};

/** OKLab distance of two flattened surfaces of a look. */
const distance = (a: Rgba, b: Rgba): number => {
  const [x, y] = [oklab(a), oklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};
const chroma = (c: Rgba): number => Math.hypot(oklab(c)[1], oklab(c)[2]);

/** A look's main surfaces, flattened: what tells it apart at a glance. */
const surfaces = (c: Combo) => {
  const color = colorsWith(tokensFor(attrsOf(c)));
  return {
    background: color('--background'),
    sidebar: color('--sidebar'),
    list: flatten(color, ['--list', '--background']),
    bar: flatten(color, ['--bar', '--background']),
    primary: color('--primary'),
  };
};

/** Threadgarden's own palettes (the rest of the named themes follow editor colour schemes). */
const OWN = new Set(Object.keys(CODE_PALETTES));

describe('named themes', () => {
  afterEach(reset);

  it('there are 21: thirteen dark, eight light; eleven are our own', () => {
    expect(named.filter((c) => c.theme === 'dark')).toHaveLength(13);
    expect(named.filter((c) => c.theme === 'light')).toHaveLength(8);
    expect(OWN.size).toBe(11);
    for (const style of OWN) expect(named.some((c) => c.style === style)).toBe(true);
  });

  it.each(named)('$style sets every colour token itself', (c) => {
    const own = declaredFor(c.style);
    expect(COLOUR_TOKENS.filter((t) => !own.has(t))).toEqual([]);
  });

  it.each(named)('$style keeps AA for error text on its background', (c) => {
    const tokens = tokensFor({ 'data-theme': c.theme, [c.attr]: c.style });
    const color = (name: string) => parseColor(`var(${name})`, (n) => tokens.get(n));
    expect(contrastRatio(color('--destructive'), color('--background'))).toBeGreaterThanOrEqual(AA);
  });

  it.each(combos.filter((c) => isNamedStyle(c.style)))(
    '$style / $accent keeps AA for status, diff and link text',
    (c) => {
      expect(measure(c, STATUS_PAIRS).filter((m) => m.ratio < AA)).toEqual([]);
    },
  );

  it.each(named)(
    '$style is two-tone: the sidebar, the list and the bars have their own colour',
    (c) => {
      const s = surfaces(c);
      expect(distance(s.sidebar, s.background)).toBeGreaterThanOrEqual(0.02);
      expect(distance(s.list, s.background)).toBeGreaterThanOrEqual(0.02);
      expect(distance(s.bar, s.background)).toBeGreaterThanOrEqual(0.03);
    },
  );

  it.each(named.filter((c) => OWN.has(c.style)))(
    '$style has coloured surfaces, not grey ones',
    (c) => {
      const s = surfaces(c);
      for (const surface of [s.background, s.sidebar, s.bar])
        expect(chroma(surface)).toBeGreaterThanOrEqual(0.015);
    },
  );

  it('every named look is clearly different from the others of its theme', () => {
    const close: string[] = [];
    for (const [i, a] of named.entries()) {
      for (const b of named.slice(i + 1)) {
        if (a.theme !== b.theme) continue;
        const [x, y] = [surfaces(a), surfaces(b)];
        const apart = Math.max(
          ...(['background', 'sidebar', 'bar', 'primary'] as const).map((k) =>
            distance(x[k], y[k]),
          ),
        );
        if (apart < 0.06) close.push(`${a.style} ~ ${b.style}: ${apart.toFixed(3)}`);
      }
    }
    expect(close).toEqual([]);
  });

  it.each(named)(
    '$style shows its own primary with the default accent; a colour accent replaces it',
    (c) => {
      const base = tokensFor({ 'data-theme': c.theme, 'data-accent': 'graphite' });
      const own = tokensFor({
        'data-theme': c.theme,
        [c.attr]: c.style,
        'data-accent': 'graphite',
      });
      expect(own.get('--primary')).not.toBe(base.get('--primary'));
      expect(own.get('--ring')).toBe('var(--primary)');
      const blue = tokensFor({ 'data-theme': c.theme, [c.attr]: c.style, 'data-accent': 'blue' });
      const plainBlue = tokensFor({ 'data-theme': c.theme, 'data-accent': 'blue' });
      expect(blue.get('--primary')).toBe(plainBlue.get('--primary'));
      // The theme's own surfaces, bars and text stay.
      for (const t of [
        '--background',
        '--foreground',
        '--muted-foreground',
        '--sidebar',
        '--list',
        '--bar',
        '--bar-foreground',
      ])
        expect(blue.get(t)).toBe(own.get(t));
    },
  );

  it.each([...OWN])("%s's code colours keep AA on its code blocks", (style) => {
    const c = named.find((x) => x.style === style)!;
    const color = colorsWith(tokensFor(attrsOf(c)));
    const block = flatten(color, [tint('--muted', 50), '--background']);
    const palette = CODE_PALETTES[style as keyof typeof CODE_PALETTES];
    const failing = Object.entries(palette)
      .map(([k, v]) => [k, Math.round(contrastRatio(parseColor(v), block) * 100) / 100] as const)
      .filter(([, r]) => r < AA);
    expect(failing).toEqual([]);
  });
});

describe("the file editor's colours", () => {
  afterEach(reset);

  it.each(combos.filter((c) => c.accent === 'graphite'))(
    '$theme / $style: every syntax colour keeps AA on the editor (the background)',
    (c) => {
      const color = colorsWith(tokensFor(attrsOf(c)));
      const background = color('--background');
      const palette =
        c.theme === 'light'
          ? EDITOR_LIGHT[c.style as keyof typeof EDITOR_LIGHT]
          : EDITOR_DARK[c.style as keyof typeof EDITOR_DARK];
      const failing = Object.entries(palette)
        .map(
          ([k, v]) =>
            [k, Math.round(contrastRatio(parseColor(v), background) * 100) / 100] as const,
        )
        .filter(([, r]) => r < AA);
      expect(failing).toEqual([]);
    },
  );
});

/** Tailwind's own colours (what the components' amber, emerald, blue and red classes were). */
const tailwindTheme = readFileSync(
  createRequire(import.meta.url).resolve('tailwindcss/theme.css'),
  'utf8',
);
const tailwind = (name: string): string =>
  new RegExp(`--color-${name}:\\s*([^;]+);`).exec(tailwindTheme)![1]!.trim();

/** Each status family, the Tailwind colour it was, and the shades the components use. */
const FAMILIES = {
  'needs-you': ['amber', [200, 300, 400, 500, 600, 700, 800, 900, 950]],
  working: ['emerald', [300, 400, 500, 600, 700, 800]],
  success: ['emerald', [100, 400, 500, 600, 700, 950]],
  'your-turn': ['blue', [400, 500, 600]],
  danger: ['red', [100, 400, 500, 700, 950]],
} as const;

describe("built-in styles keep today's look", () => {
  afterEach(reset);

  it.each(combos.filter((c) => !isNamedStyle(c.style)))(
    "$theme / $style / $accent: status colours are Tailwind's, the bars and list as before",
    (c) => {
      const tokens = tokensFor(attrsOf(c));
      for (const [family, [hue, shades]] of Object.entries(FAMILIES))
        for (const shade of shades)
          expect(tokens.get(`--${family}-${shade}`)).toBe(tailwind(`${hue}-${shade}`));
      expect(tokens.get('--link')).toBe(tailwind(c.theme === 'light' ? 'blue-700' : 'blue-400'));
      // Before the bar tokens the bars were `bg-muted/40` and used the page's tokens.
      expect(tokens.get('--bar')).toBe('color-mix(in oklab, var(--muted) 40%, transparent)');
      expect(tokens.get('--bar-foreground')).toBe('var(--foreground)');
      expect(tokens.get('--bar-muted-foreground')).toBe('var(--muted-foreground)');
      expect(tokens.get('--bar-border')).toBe('var(--border)');
      expect(tokens.get('--bar-accent')).toBe('var(--accent)');
      expect(tokens.get('--bar-accent-foreground')).toBe('var(--accent-foreground)');
      expect(tokens.get('--list')).toBe('var(--background)');
    },
  );
});

describe('theme contrast', () => {
  afterEach(reset);

  it('parses the token sets from the stylesheets', () => {
    const light = tokensFor({ 'data-theme': 'light' });
    expect(light.get('--background')).toBe('oklch(1 0 0)');
    expect(light.get('--primary')).toBe('oklch(0.205 0 0)');
    const dark = tokensFor({ 'data-theme': 'dark' });
    expect(dark.get('--background')).toBe('oklch(0.145 0 0)');
    const midnightBlue = tokensFor({
      'data-theme': 'dark',
      'data-dark-style': 'midnight',
      'data-accent': 'blue',
    });
    expect(midnightBlue.get('--background')).toBe('oklch(0 0 0)');
    expect(midnightBlue.get('--accent')).toMatch(/^color-mix/);
  });

  it('defaults (graphite, default styles) are exactly the pre-v1.3 tokens', () => {
    for (const theme of ['light', 'dark']) {
      const before = tokensFor({ 'data-theme': theme });
      const after = tokensFor({
        'data-theme': theme,
        'data-accent': 'graphite',
        'data-light-style': 'default',
        'data-dark-style': 'default',
        'data-ui-font': 'inter',
      });
      // Inter is stated for the preview; it is the same font list as layout.css's fallback.
      expect(after.get('--font-ui')).toBe("'Inter Variable', sans-serif");
      expect(css).toContain("--font-sans: var(--font-ui, 'Inter Variable', sans-serif);");
      after.delete('--font-ui');
      expect(Object.fromEntries(after)).toEqual(Object.fromEntries(before));
      root.removeAttribute('data-ui-font');
    }
  });

  it.each(combos)('$theme / $style / $accent keeps AA for text and the primary button', (c) => {
    const failing = measure(c).filter((m) => m.ratio < AA);
    expect(failing).toEqual([]);
  });

  it('the default light look meets AA for muted text too (0.54, was 0.556 before v1.3)', () => {
    const c = combos.find(
      (x) => x.theme === 'light' && x.style === 'default' && x.accent === 'graphite',
    )!;
    const measured = Object.fromEntries(measure(c).map((m) => [m.pair, m.ratio]));
    expect(measured).toMatchObject({
      '--muted-foreground on --muted': 4.64,
      '--muted-foreground on --accent': 4.64,
    });
  });

  it('keeps every new colour inside sRGB (no gamut clipping changes the maths)', () => {
    const outside: string[] = [];
    for (const c of combos) {
      const tokens = tokensFor({
        'data-theme': c.theme,
        [c.attr]: c.style,
        'data-accent': c.accent,
      });
      for (const name of ['--primary', '--primary-foreground', '--background', '--accent']) {
        const excess = gamutExcess(`var(${name})`, (n) => tokens.get(n));
        if (excess > 0.002) outside.push(`${c.theme}/${c.style}/${c.accent} ${name}: ${excess}`);
      }
    }
    expect(outside).toEqual([]);
  });

  it('prints the ratios when THREADGARDEN_CONTRAST_REPORT is set', () => {
    if (!process.env.THREADGARDEN_CONTRAST_REPORT) return;
    const pairs = [...TEXT_PAIRS, ...STATUS_PAIRS];
    const header = ['theme', 'style', 'accent', ...pairs.map(([t, ...on]) => `${t}/${on[0]}`)];
    const rows = combos.map((c) => [
      c.theme,
      c.style,
      c.accent,
      ...measure(c, pairs).map((m) => m.ratio),
    ]);
    console.log([header, ...rows].map((r) => r.join('\t')).join('\n'));
  });
});

/** How a machine's usage reading is worded and coloured (the Machines page, the machine's heading). */
import { loadOf, type MachineInfo, type MachineStats } from '@threadgarden/protocol';

export type UsageTone = 'neutral' | 'amber' | 'red';

/** From this share (percent) a figure turns amber, then red. Only a colour: nothing is ever limited. */
export const USAGE_AMBER = 80;
export const USAGE_RED = 90;

export const usageTone = (percent: number): UsageTone =>
  percent >= USAGE_RED ? 'red' : percent >= USAGE_AMBER ? 'amber' : 'neutral';

/** The same colours as the usage dialog. */
export const toneText = (t: UsageTone): string =>
  t === 'red'
    ? 'text-danger-700 dark:text-danger-400'
    : t === 'amber'
      ? 'text-needs-you-700 dark:text-needs-you-400'
      : '';

export const toneBar = (t: UsageTone): string =>
  t === 'red' ? 'bg-danger-500' : t === 'amber' ? 'bg-needs-you-500' : 'bg-primary';

export const memoryPercent = (s: MachineStats): number => loadOf(s).ram;

/** The used share of the disk. */
export const diskPercent = (s: MachineStats): number | null => loadOf(s).disk;

/** The figures of a machine's load, in the order they are shown everywhere. */
export const LOAD_FIGURES = ['ram', 'cpu', 'disk'] as const;
export type LoadFigure = (typeof LOAD_FIGURES)[number];

export const FIGURE_LABELS: Record<LoadFigure, string> = { ram: 'RAM', cpu: 'CPU', disk: 'Disk' };

/** One figure in whole percent; null: not read (a CPU's first reading, a disk that can't be). */
export const figurePercent = (s: MachineStats, figure: LoadFigure): number | null =>
  loadOf(s)[figure];

/**
 * The figures to show of a reading: a CPU not read yet stays (null, shown as
 * a dash), a disk that can't be read is left out.
 */
export const figuresOf = (
  s: MachineStats,
  figures: readonly LoadFigure[],
): { figure: LoadFigure; percent: number | null }[] =>
  figures
    .map((figure) => ({ figure, percent: figurePercent(s, figure) }))
    .filter((f) => f.percent !== null || f.figure !== 'disk');

/** The same in words: 'RAM 48%, CPU 12%, disk 61%'. */
export const loadWords = (s: MachineStats, figures: readonly LoadFigure[]): string =>
  figuresOf(s, figures)
    .map(({ figure, percent }) => {
      const name = figure === 'disk' ? 'disk' : FIGURE_LABELS[figure];
      return percent === null ? `${name} not read yet` : `${name} ${percent}%`;
    })
    .join(', ');

const GB = 1024 ** 3;
const TB = 1024 ** 4;

const trim = (n: number, digits: number): string => n.toFixed(digits).replace(/\.0$/, '');

/** Binary units: "14.6 GB", "120 GB", "1.8 TB". */
export const bytesText = (n: number): string => {
  if (n >= TB) return `${trim(n / TB, 1)} TB`;
  const gb = n / GB;
  return `${gb >= 100 ? Math.round(gb) : trim(gb, 1)} GB`;
};

export const uptimeText = (seconds: number): string => {
  if (seconds < 3600) return `up ${Math.max(1, Math.floor(seconds / 60))} min`;
  if (seconds < 86_400) return `up ${Math.floor(seconds / 3600)} h`;
  const days = Math.floor(seconds / 86_400);
  return `up ${days} ${days === 1 ? 'day' : 'days'}`;
};

const memoryText = (s: MachineStats, wsl: boolean, of: string): string => {
  const total = bytesText(s.memory.total);
  const used = bytesText(s.memory.used);
  const unit = total.slice(total.indexOf(' '));
  const usedShort = used.endsWith(unit) ? used.slice(0, -unit.length) : used;
  return `${usedShort}${of}${total}${wsl ? " (WSL's share)" : ''}`;
};
const ramText = (s: MachineStats, wsl: boolean): string => `RAM ${memoryText(s, wsl, ' / ')}`;

const coresText = (n: number): string => `${n} ${n === 1 ? 'core' : 'cores'}`;

/** What a percentage is of: '29.1 of 32 GB', '16 cores', '446 GB free'. */
export const figureDetail = (s: MachineStats, figure: LoadFigure, wsl: boolean): string =>
  figure === 'ram'
    ? memoryText(s, wsl, ' of ')
    : figure === 'cpu'
      ? coresText(s.cpu.cores)
      : s.disk
        ? `${bytesText(s.disk.free)} free`
        : '';

const diskText = (s: MachineStats): string | null =>
  s.disk ? `Disk ${bytesText(s.disk.free)} free` : null;

const join = (parts: (string | null)[]): string => parts.filter((p) => p !== null).join(' · ');

/** The one-line summary: 'RAM 14.6 / 16 GB · CPU 37% · Disk 120 GB free'. */
export const usageTitle = (s: MachineStats, wsl: boolean): string =>
  join([
    ramText(s, wsl),
    s.cpu.percent === null ? 'CPU —' : `CPU ${Math.round(s.cpu.percent)}%`,
    diskText(s),
  ]);

/** The same with the core count and the uptime. */
export const usageDetail = (s: MachineStats, wsl: boolean): string =>
  join([
    ramText(s, wsl),
    s.cpu.percent === null
      ? 'CPU —'
      : `CPU ${Math.round(s.cpu.percent)}% of ${coresText(s.cpu.cores)}`,
    diskText(s),
    uptimeText(s.uptime),
  ]);

/** 'Windows', 'macOS', 'WSL', or the Linux distribution's name. */
export const osLabel = (info: MachineInfo | null): string => {
  if (!info) return 'Linux';
  if (info.platform === 'win32') return 'Windows';
  if (info.platform === 'darwin') return 'macOS';
  if (info.host === 'wsl') return 'WSL';
  return info.distro ?? 'Linux';
};

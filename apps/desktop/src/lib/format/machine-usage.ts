/** How a machine's usage reading is worded and coloured (the Machines page, the machine's heading). */
import type { MachineInfo, MachineStats } from '@threadgarden/protocol';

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

const share = (part: number, whole: number): number =>
  whole > 0 ? Math.round((part / whole) * 100) : 0;

export const memoryPercent = (s: MachineStats): number => share(s.memory.used, s.memory.total);

/** The used share of the disk. */
export const diskPercent = (s: MachineStats): number | null =>
  s.disk ? share(s.disk.total - s.disk.free, s.disk.total) : null;

/** The figures of a machine's load, in the order they are shown everywhere. */
export const LOAD_FIGURES = ['ram', 'cpu', 'disk'] as const;
export type LoadFigure = (typeof LOAD_FIGURES)[number];

export const FIGURE_LABELS: Record<LoadFigure, string> = { ram: 'RAM', cpu: 'CPU', disk: 'Disk' };

/** One figure in whole percent; null: not read (a CPU's first reading, a disk that can't be). */
export const figurePercent = (s: MachineStats, figure: LoadFigure): number | null =>
  figure === 'ram'
    ? memoryPercent(s)
    : figure === 'disk'
      ? diskPercent(s)
      : s.cpu.percent === null
        ? null
        : Math.round(s.cpu.percent);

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

const ramText = (s: MachineStats, wsl: boolean): string => {
  const total = bytesText(s.memory.total);
  const used = bytesText(s.memory.used);
  const unit = total.slice(total.indexOf(' '));
  const usedShort = used.endsWith(unit) ? used.slice(0, -unit.length) : used;
  return `RAM ${usedShort} / ${total}${wsl ? " (WSL's share)" : ''}`;
};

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
      : `CPU ${Math.round(s.cpu.percent)}% of ${s.cpu.cores} ${s.cpu.cores === 1 ? 'core' : 'cores'}`,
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

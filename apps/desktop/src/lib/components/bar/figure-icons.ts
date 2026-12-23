import CpuIcon from '@lucide/svelte/icons/cpu';
import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
import MemoryStickIcon from '@lucide/svelte/icons/memory-stick';
import type { LoadFigure } from '#lib/format/machine-usage.js';

export const FIGURE_ICONS: Record<LoadFigure, typeof CpuIcon> = {
  ram: MemoryStickIcon,
  cpu: CpuIcon,
  disk: HardDriveIcon,
};

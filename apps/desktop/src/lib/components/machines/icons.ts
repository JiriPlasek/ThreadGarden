import Bot from '@lucide/svelte/icons/bot';
import Cloud from '@lucide/svelte/icons/cloud';
import Cpu from '@lucide/svelte/icons/cpu';
import Database from '@lucide/svelte/icons/database';
import Globe from '@lucide/svelte/icons/globe';
import House from '@lucide/svelte/icons/house';
import Laptop from '@lucide/svelte/icons/laptop';
import Monitor from '@lucide/svelte/icons/monitor';
import Rocket from '@lucide/svelte/icons/rocket';
import Server from '@lucide/svelte/icons/server';
import Star from '@lucide/svelte/icons/star';
import Zap from '@lucide/svelte/icons/zap';
import { MACHINE_ICON_IDS } from '#lib/state/machines.svelte.js';

export const glyphs = {
  monitor: Monitor,
  server: Server,
  laptop: Laptop,
  cloud: Cloud,
  cpu: Cpu,
  database: Database,
  house: House,
  globe: Globe,
  rocket: Rocket,
  bot: Bot,
  zap: Zap,
  star: Star,
};

export const machineIcons = MACHINE_ICON_IDS.map((id) => ({
  id,
  label: id === 'cpu' ? 'CPU' : id[0]!.toUpperCase() + id.slice(1),
  Icon: glyphs[id],
}));

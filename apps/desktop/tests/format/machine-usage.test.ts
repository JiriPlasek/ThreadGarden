import type { MachineInfo, MachineStats } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import {
  bytesText,
  diskPercent,
  memoryPercent,
  osLabel,
  toneBar,
  toneText,
  uptimeText,
  usageDetail,
  usageTitle,
  usageTone,
} from '../../src/lib/format/machine-usage';

const GB = 1024 ** 3;
const stats = (over: Partial<MachineStats> = {}): MachineStats => ({
  at: 1,
  memory: { total: 16 * GB, used: 14.6 * GB },
  cpu: { percent: 37, cores: 8 },
  disk: { total: 500 * GB, free: 120 * GB },
  uptime: 6 * 86400,
  ...over,
});
const info = (over: Partial<MachineInfo>): MachineInfo => ({
  id: 'a',
  name: 'a',
  platform: 'linux',
  headless: false,
  home: '/',
  capabilities: [],
  ...over,
});

describe('usage tones', () => {
  it('amber from 80, red from 90', () => {
    expect(usageTone(79)).toBe('neutral');
    expect(usageTone(80)).toBe('amber');
    expect(usageTone(89)).toBe('amber');
    expect(usageTone(90)).toBe('red');
  });
  it('classes', () => {
    expect(toneText('neutral')).toBe('');
    expect(toneText('amber')).toBe('text-needs-you-700 dark:text-needs-you-400');
    expect(toneText('red')).toBe('text-danger-700 dark:text-danger-400');
    expect(toneBar('neutral')).toBe('bg-primary');
    expect(toneBar('amber')).toBe('bg-needs-you-500');
    expect(toneBar('red')).toBe('bg-danger-500');
  });
});

describe('shares', () => {
  it('rounds memory and disk used', () => {
    expect(memoryPercent(stats())).toBe(91);
    expect(diskPercent(stats())).toBe(76);
    expect(diskPercent(stats({ disk: null }))).toBeNull();
  });
});

describe('bytesText', () => {
  it('writes sizes', () => {
    expect(bytesText(16 * GB)).toBe('16 GB');
    expect(bytesText(14.6 * GB)).toBe('14.6 GB');
    expect(bytesText(120 * GB)).toBe('120 GB');
    expect(bytesText(1.8 * 1024 ** 4)).toBe('1.8 TB');
  });
});

describe('uptimeText', () => {
  it('writes minutes, hours and days', () => {
    expect(uptimeText(720)).toBe('up 12 min');
    expect(uptimeText(3 * 3600)).toBe('up 3 h');
    expect(uptimeText(86400)).toBe('up 1 day');
    expect(uptimeText(6 * 86400)).toBe('up 6 days');
  });
});

describe('usageTitle and usageDetail', () => {
  it('title', () => {
    expect(usageTitle(stats(), false)).toBe('RAM 14.6 / 16 GB · CPU 37% · Disk 120 GB free');
  });
  it('CPU not known yet', () => {
    expect(usageTitle(stats({ cpu: { percent: null, cores: 8 } }), false)).toBe(
      'RAM 14.6 / 16 GB · CPU — · Disk 120 GB free',
    );
  });
  it('no disk part without a disk', () => {
    expect(usageTitle(stats({ disk: null }), false)).toBe('RAM 14.6 / 16 GB · CPU 37%');
  });
  it("a WSL worker's memory is its share", () => {
    const s = stats({ memory: { total: 8 * GB, used: 6.6 * GB } });
    expect(usageTitle(s, true)).toBe("RAM 6.6 / 8 GB (WSL's share) · CPU 37% · Disk 120 GB free");
  });
  it('detail', () => {
    expect(usageDetail(stats(), false)).toBe(
      'RAM 14.6 / 16 GB · CPU 37% of 8 cores · Disk 120 GB free · up 6 days',
    );
    expect(usageDetail(stats({ cpu: { percent: null, cores: 8 }, disk: null }), true)).toBe(
      "RAM 14.6 / 16 GB (WSL's share) · CPU — · up 6 days",
    );
  });
});

describe('osLabel', () => {
  it('names the system', () => {
    expect(osLabel(info({ platform: 'win32' }))).toBe('Windows');
    expect(osLabel(info({ platform: 'darwin' }))).toBe('macOS');
    expect(osLabel(info({ host: 'wsl' }))).toBe('WSL');
    expect(osLabel(info({ distro: 'Ubuntu' }))).toBe('Ubuntu');
    expect(osLabel(info({}))).toBe('Linux');
    expect(osLabel(null)).toBe('Linux');
  });
});

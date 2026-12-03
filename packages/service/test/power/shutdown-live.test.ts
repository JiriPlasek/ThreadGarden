/**
 * The push check before a shutdown looks in the folders of chats started moments ago,
 * which the history index does not know until their transcript is read.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachinePowerStatus, PowerConfig } from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { startService } from '../../src/main.js';
import { PowerStore } from '../../src/power/store.js';
import { ruleText } from '../../src/power/rules.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { startFakeTasmota, type FakeTasmota } from '../../src/testing/fake-tasmota.js';
import { TestClient } from '../e2e/ws-client.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const fakes: FakeTasmota[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe.skipIf(!hasGit)('the push check before a shutdown', () => {
  it('includes the folder of a live chat the history index does not know yet', async () => {
    const f = await startFakeTasmota({ password: 'pw' });
    fakes.push(f);
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-shutdown-live-'));
    dirs.push(dir);
    const config: PowerConfig = {
      kind: 'tasmota-zigbee',
      address: f.address,
      device: 'UbuntuPlug',
      offWatts: 5,
      minOffSeconds: 90,
      measured: { running: null, standby: null },
    };
    f.rules[1] = { text: ruleText(config), on: true };
    await mkdir(join(dir, 'data'), { recursive: true });
    new PowerStore(join(dir, 'data')).save(config, 'pw');
    // A repository with a remote and a file that was never committed.
    const repo = join(dir, 'wobble-repo');
    await mkdir(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/wobble.git'], {
      cwd: repo,
    });
    await writeFile(join(repo, 'notes.txt'), 'not committed');

    const adapter = new FakeAdapter();
    const svc = await startService({
      dataDir: join(dir, 'data'),
      claudeConfigDir: join(dir, 'claude'),
      adapter,
      claude: { path: '/bin/claude', version: '2.1.314' },
      externalRun: async () => '[]',
      sessionEnv: { PATH: '/usr/bin' },
      installSignalHandlers: false,
      headless: true,
      platform: 'linux',
      poweroff: async () => {},
      host: null,
      remote: { addresses: ['127.0.0.1'], port: 0 },
      logger: { debug() {}, info() {}, warn() {}, error() {}, flush: async () => {} },
    });
    const client = await TestClient.connect(svc.port, svc.token);
    try {
      await client.call('chat.create', { cwd: repo, text: 'Start something.' });
      const res = await client.call<MachinePowerStatus>('power.shutdown', { force: false });
      expect(res.phase).toBe('blocked');
      expect(res.unpushed.map((u) => u.repo)).toEqual([expect.stringContaining('wobble-repo')]);
    } finally {
      await client.close();
      await svc.close();
    }
  });
});

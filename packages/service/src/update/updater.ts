/**
 * A headless machine updating itself: what the owner did by hand over SSH.
 * Downloads a release, checks it and unpacks it, then hands over to the apply
 * script in its own systemd unit (Linux) or detached PowerShell (native Windows),
 * because the install restarts this service.
 *
 * Everything that must outlive that restart is in `<dataDir>/update/`:
 * - `pending.json`: `{version, from}`, the update handed over to the script;
 * - `skipped`: the sudo steps install.sh left out, one per line;
 * - `last.json`: how the last update ended (a `done` or `failed` `UpdateStatus`);
 * - `<version>/`: the download;
 * - `apply.sh` / `apply.ps1` and `install.log`: the script and installer output;
 * - `apply.pid`: the detached Windows apply process, while it works.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { access, constants, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { replaceFile } from '../replace-file.js';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  SkippedStepSchema,
  UPDATE_ERRORS,
  UpdateStatusSchema,
  VERSION_PATTERN,
  type SkippedStep,
  type UpdateFailure,
  type UpdateStage,
  type UpdateStartResult,
  type UpdateStatus,
} from '@threadgarden/protocol';
import { z } from 'zod';
import type { Logger } from '../logger.js';
import { startDetached } from '../detach.js';
import { isAlive } from '../discovery.js';
import { ServiceError } from '../server/router.js';
import { APPLY_SCRIPT, applyArgs } from './apply-script.js';
import { WINDOWS_APPLY_SCRIPT } from './windows-apply-script.js';
import { fetchChecked, type Fetch } from './github.js';

const RELEASES = 'https://github.com/JiriPlasek/ThreadGarden/releases/download';
/** The whole tarball over a slow line; `fetchChecked`'s default is for small answers. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** `tar` on a slow disk is the longest of these; none of them ever asks for input. */
const RUN_TIMEOUT_MS = 5 * 60_000;
/** The status carries a reason for the card; the service log has the rest. */
const DETAIL_MAX_CHARS = 200;
/** How often this service looks whether the apply script it launched still runs. */
const APPLY_CHECK_MS = 10_000;
/** Where install.sh writes the power-off rule (its `POLKIT_RULES_DIR` default). */
const POLKIT_RULES_DIR = '/etc/polkit-1/rules.d';
const POLKIT_RULE = '49-threadgarden-power.rules';

/** The rule install.sh writes for `user`, as its `polkit_rule_text` (a test holds them together). */
export const polkitRuleText = (user: string): string =>
  [
    `// Lets the Threadgarden service of ${user} power the machine off (idle shutdown).`,
    'polkit.addRule(function (action, subject) {',
    '  if ((action.id == "org.freedesktop.login1.power-off" ||',
    '       action.id == "org.freedesktop.login1.power-off-multiple-sessions") &&',
    `      subject.user == "${user}") {`,
    '    return polkit.Result.YES;',
    '  }',
    '});',
  ].join('\n');

export type Run = (
  cmd: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Runs a command. A failure to run at all is a non-zero code too, with the reason in `stderr`. */
export const runCommand: Run = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: RUN_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout, stderr: err && !stderr ? err.message : stderr });
    });
  });

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const shortDetail = (text: string): string =>
  (text.trim().split('\n')[0] ?? '').trim().slice(0, DETAIL_MAX_CHARS);

/** A name systemd accepts: `VERSION_PATTERN` allows `+`, which a unit name does not. */
const unitName = (version: string): string =>
  `threadgarden-update-${version.replace(/[^A-Za-z0-9:_.-]/g, '_')}`;

const PendingSchema = z.object({
  version: z.string().regex(VERSION_PATTERN),
  from: z.string().regex(VERSION_PATTERN),
});
type Pending = z.infer<typeof PendingSchema>;

/** How much of `install.log` the service log gets. */
const INSTALL_LOG_LINES = 200;
const INSTALL_LOG_BYTES = 64 * 1024;

/** The last `bytes` of a file, as text. */
const readTail = async (file: string, bytes: number): Promise<string> => {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
};

/** Only an update's end is ever written to `last.json`. */
const LastSchema = UpdateStatusSchema.refine((s) => s.state === 'done' || s.state === 'failed');

export type UpdaterDeps = {
  dataDir: string;
  currentVersion: string;
  /** Holds the release directories and `current` (default the one install.sh uses). */
  installBase?: string;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default `process.arch`. */
  arch?: NodeJS.Architecture;
  fetch: Fetch;
  /** Default `runCommand`: `tar`, `systemd-run` and `systemctl`. */
  run?: Run;
  /** Windows apply process, independent of the service being replaced. */
  detach?: typeof startDetached;
  /** How many chats, and project processes, an update would stop. */
  busyCount: () => Promise<number>;
  /** How many of them hold a `/loop` wake-up or a scheduled prompt (default none). */
  loopCount?: () => number;
  /** How many of them are running project processes (default none). */
  processCount?: () => number;
  emit: (s: UpdateStatus) => void;
  log: Pick<Logger, 'info' | 'warn' | 'error'>;
  /** Whose lingering a skipped step was about (default the user running this service). */
  user?: string;
  /** Default `APPLY_CHECK_MS`. */
  applyCheckMs?: number;
  /** Default `POLKIT_RULES_DIR`. */
  polkitRulesDir?: string;
};

export class MachineUpdater {
  private readonly updateDir: string;
  private readonly installBase: string;
  private readonly run: Run;
  /**
   * This process's own knowledge: the update it is running, or how one ended
   * when `last.json` couldn't say so. Otherwise the files are the status.
   */
  private memory: UpdateStatus | undefined;
  /** Between a start's first check and the update being under way. */
  private starting = false;
  private reconciling: Promise<void> = Promise.resolve();
  /** `status` can be asked often: a bad file is logged once. */
  private readonly warned = new Set<string>();

  constructor(private readonly deps: UpdaterDeps) {
    this.updateDir = path.join(deps.dataDir, 'update');
    this.installBase =
      deps.installBase ??
      ((deps.platform ?? process.platform) === 'win32'
        ? path.join(
            process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
            'threadgarden-headless',
          )
        : path.join(os.homedir(), '.local', 'share', 'threadgarden-headless'));
    this.run = deps.run ?? runCommand;
  }

  /**
   * An installed x64 Linux or native Windows worker, with `current` in place.
   */
  supported(): boolean {
    return (
      ['linux', 'win32'].includes(this.deps.platform ?? process.platform) &&
      (this.deps.arch ?? process.arch) === 'x64' &&
      existsSync(path.join(this.installBase, 'current'))
    );
  }

  status(): UpdateStatus {
    if (this.memory) return this.memory;
    const last = this.readLast();
    if (last) return last;
    const pending = this.readPending();
    return pending
      ? { state: 'running', version: pending.version, from: pending.from, stage: 'restarting' }
      : { state: 'idle' };
  }

  /** Answers once the update is under way; it goes on from there and reports through `emit`. */
  async start(version: string, force: boolean): Promise<UpdateStartResult> {
    if (!VERSION_PATTERN.test(version)) {
      throw new ServiceError(UPDATE_ERRORS.INVALID_VERSION, 'That is not a release version');
    }
    if (version === this.deps.currentVersion) {
      throw new ServiceError(UPDATE_ERRORS.ALREADY_CURRENT, `This machine already runs ${version}`);
    }
    if (this.starting || this.status().state === 'running') {
      throw new ServiceError(UPDATE_ERRORS.UPDATE_RUNNING, 'An update is already running');
    }
    this.starting = true;
    try {
      // It sweeps downloads away, so this one begins after it.
      await this.reconciling;
      if (!force) {
        const busy = await this.deps.busyCount();
        if (busy > 0) {
          const loops = this.deps.loopCount?.() ?? 0;
          const processes = this.deps.processCount?.() ?? 0;
          return {
            started: false,
            busy,
            ...(loops > 0 ? { loops } : {}),
            ...(processes > 0 ? { processes } : {}),
          };
        }
      }
      this.stage(version, 'downloading');
      void this.perform(version);
      return { started: true };
    } finally {
      this.starting = false;
    }
  }

  /**
   * Runs once this service has finished starting and can be reached (ruling R6): an
   * update waiting for that ends here. `done` is what the apply script waits for, so
   * a version that dies before this point never writes it, and is rolled back. Never
   * rejects.
   */
  reconcile(): Promise<void> {
    this.reconciling = this.settle().catch((err: unknown) =>
      this.deps.log.error(`update reconcile: ${errorText(err)}`),
    );
    return this.reconciling;
  }

  private async settle(): Promise<void> {
    if (this.starting || this.memory?.state === 'running') return;
    const pending = this.readPending();
    if (pending) {
      const here = pending.version === this.deps.currentVersion;
      // The script is still at work: what happens next comes with its restart.
      if (!here && (await this.unitActive(pending.version))) return;
      const last = this.readLast();
      // The script's own outcome says more than anything that can be told from here.
      if (last?.state !== 'failed' || last.version !== pending.version) {
        await this.finish(pending, here);
      }
      await this.logInstallTail(pending.version);
      await rm(this.file('pending.json'), { force: true });
      await rm(this.file('apply.pid'), { force: true });
    }
    await rm(this.file('skipped'), { force: true });
    await this.removeDownloads();
    if (!pending) await this.dropFixedSteps();
  }

  /** The installer's output stays in the update folder; its end goes in the service log, once per update. */
  private async logInstallTail(version: string): Promise<void> {
    try {
      const text = await readTail(this.file('install.log'), INSTALL_LOG_BYTES);
      const lines = text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      if (lines.length === 0) return;
      const tail = lines.slice(-INSTALL_LOG_LINES);
      this.deps.log.info(
        `update: install.log of the update to ${version} (last lines):\n${tail.join('\n')}`,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.deps.log.warn(`update: reading install.log: ${errorText(err)}`);
    }
  }

  private async finish(pending: Pending, here: boolean): Promise<void> {
    const { version, from } = pending;
    let outcome: UpdateStatus;
    if (here) {
      outcome = { state: 'done', version, from, skipped: await this.readSkipped() };
    } else {
      // A power cut, or the unit killed: nothing is left to end this update.
      const detail = `The update to ${version} stopped before it finished`;
      this.deps.log.error(`update: ${detail}; still running ${this.deps.currentVersion}`);
      outcome = { state: 'failed', version, from, reason: 'install', detail };
      // So it never reads as running, even if the file can't be written. A `done`
      // that can't be written stays unsaid: the script has to roll that one back.
      this.memory = outcome;
    }
    await this.writeFileAtomic('last.json', JSON.stringify(outcome));
    this.tell(outcome);
  }

  /**
   * A step the last update skipped that the owner has put in place by hand since
   * (running install.sh over SSH, which also restarts this service) stops showing.
   * Only a check that says so drops a step: one that can't tell keeps the note.
   */
  private async dropFixedSteps(): Promise<void> {
    if (this.memory || (this.deps.platform ?? process.platform) === 'win32') return;
    const last = this.readLast();
    if (last?.state !== 'done' || last.skipped.length === 0) return;
    const still: SkippedStep[] = [];
    for (const step of last.skipped) {
      if (!(await this.inPlace(step))) still.push(step);
    }
    if (still.length === last.skipped.length) return;
    const now: UpdateStatus = { ...last, skipped: still };
    await this.writeFileAtomic('last.json', JSON.stringify(now));
    this.tell(now);
  }

  /** The same questions install.sh asks, unattended. */
  private async inPlace(step: SkippedStep): Promise<boolean> {
    try {
      const user = this.deps.user ?? os.userInfo().username;
      if (step === 'linger') {
        const r = await this.run('loginctl', ['show-user', user, '-p', 'Linger']);
        return r.code === 0 && r.stdout.trim() === 'Linger=yes';
      }
      // The rule itself, where it can be read. polkit says yes to a user at the
      // console even without it, and may count this service as that user's session.
      const dir = this.deps.polkitRulesDir ?? POLKIT_RULES_DIR;
      try {
        const text = await readFile(path.join(dir, POLKIT_RULE), 'utf8');
        // `$(cat …)` in install.sh drops trailing newlines too.
        return text.replace(/\n+$/, '') === polkitRuleText(user);
      } catch (err) {
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        if (
          missing &&
          (await access(dir, constants.X_OK).then(
            () => true,
            () => false,
          ))
        ) {
          return false;
        }
      }
      // A rule that can't be read: polkit's own answer for this service.
      const r = await this.run('pkcheck', [
        '--action-id',
        'org.freedesktop.login1.power-off',
        '--process',
        String(process.pid),
      ]);
      return r.code === 0;
    } catch (err) {
      this.deps.log.warn(`update: checking the skipped step ${step}: ${errorText(err)}`);
      return false;
    }
  }

  private async unitActive(version: string): Promise<boolean> {
    try {
      if ((this.deps.platform ?? process.platform) === 'win32') {
        const pid = Number(await readFile(this.file('apply.pid'), 'utf8'));
        return Number.isSafeInteger(pid) && pid > 0 && isAlive(pid);
      }
      const r = await this.run('systemctl', ['--user', 'is-active', unitName(version)]);
      return r.code === 0;
    } catch (err) {
      this.deps.log.warn(`update: checking the apply process or unit: ${errorText(err)}`);
      return false;
    }
  }

  /** The update itself, after `start` has answered. Every failure ends in `fail`. */
  private async perform(version: string): Promise<void> {
    const from = this.deps.currentVersion;
    const download = path.join(this.updateDir, version);
    const folder = `threadgarden-headless-${version}`;
    const windows = (this.deps.platform ?? process.platform) === 'win32';
    const tarName = `${folder}-${windows ? 'windows-x64.zip' : 'linux-x64.tar.gz'}`;
    const tarball = path.join(download, tarName);
    const url = `${RELEASES}/v${version}/${tarName}`;
    let reason: UpdateFailure = 'download';
    try {
      // A service that dies from here on would come back showing it as this update's end.
      await rm(this.file('last.json'), { force: true });
      await rm(download, { recursive: true, force: true });
      await mkdir(download, { recursive: true });
      const actual = await this.downloadTo(url, tarball);
      const sums = await (await fetchChecked(`${url}.sha256`, this.deps)).text();

      reason = 'checksum';
      const expected = /^([0-9a-f]{64})(\s|$)/i.exec(sums)?.[1]?.toLowerCase();
      if (expected === undefined) throw new Error('The checksum file has no sha256 in it');
      if (expected !== actual) {
        throw new Error(`The download's checksum didn't match (${actual}, not ${expected})`);
      }

      reason = 'unpack';
      this.stage(version, 'installing');
      const unpacked = await this.run(
        windows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar',
        [windows ? '-xf' : '-xzf', tarball, '-C', download],
      );
      if (unpacked.code !== 0) throw new Error(`tar failed: ${unpacked.stderr}`);
      const found = (await readFile(path.join(download, folder, 'VERSION'), 'utf8')).trim();
      if (found !== version) throw new Error(`The release says it is ${found}, not ${version}`);

      reason = 'install';
      await this.launch(
        version,
        from,
        path.join(download, folder, windows ? 'install.ps1' : 'install.sh'),
      );
      this.stage(version, 'restarting');
      this.watchApply(version);
    } catch (err) {
      await this.fail(version, reason, errorText(err));
    }
  }

  /**
   * The apply script restarts this service, so while this service still runs the
   * script should too. One that is gone (killed, or its unit stopped before it got
   * to the install's restart) would leave the update reading running for good.
   */
  private watchApply(version: string): void {
    const timer = setTimeout(() => {
      this.checkApply(version).catch((err: unknown) =>
        this.deps.log.error(`update: following the apply script: ${errorText(err)}`),
      );
    }, this.deps.applyCheckMs ?? APPLY_CHECK_MS);
    timer.unref();
  }

  private async checkApply(version: string): Promise<void> {
    const s = this.memory;
    if (s?.state !== 'running' || s.version !== version) return;
    if (this.readPending()?.version !== version) {
      // The script ended the update itself (a rollback that couldn't stop this
      // service): its outcome is in last.json.
      this.memory = undefined;
      this.tell(this.status());
      return;
    }
    if (!(await this.applyGone(version))) return this.watchApply(version);
    this.deps.log.error(
      `update: the apply script for ${version} ended, and this service still runs`,
    );
    this.memory = undefined;
    await this.settle();
    // An outcome the script wrote itself is the status now; `finish` told its own.
    if (!this.memory) this.tell(this.status());
  }

  /** The apply script is known to have ended; anything unclear counts as still at work. */
  private async applyGone(version: string): Promise<boolean> {
    try {
      if ((this.deps.platform ?? process.platform) === 'win32') {
        const pid = Number(await readFile(this.file('apply.pid'), 'utf8'));
        return Number.isSafeInteger(pid) && pid > 0 && !isAlive(pid);
      }
      const r = await this.run('systemctl', ['--user', 'is-active', unitName(version)]);
      return r.code !== 0 && ['inactive', 'failed'].includes(r.stdout.trim());
    } catch {
      return false;
    }
  }

  /** Streams to `to` and answers its sha256: a release is too big to hold in memory. */
  private async downloadTo(url: string, to: string): Promise<string> {
    const res = await fetchChecked(url, this.deps, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
    if (!res.body) throw new Error('GitHub answered without a body');
    const hash = createHash('sha256');
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(to),
    );
    return hash.digest('hex');
  }

  private async launch(version: string, from: string, installSh: string): Promise<void> {
    const windows = (this.deps.platform ?? process.platform) === 'win32';
    await this.writeFileAtomic(
      windows ? 'apply.ps1' : 'apply.sh',
      windows ? WINDOWS_APPLY_SCRIPT : APPLY_SCRIPT,
    );
    // A `done` from an earlier update would pass for this one, and old skipped
    // steps would show a false note.
    await rm(this.file('last.json'), { force: true });
    await rm(this.file('skipped'), { force: true });
    await this.writeFileAtomic('pending.json', JSON.stringify({ version, from }));
    if (windows) {
      const pid = await (this.deps.detach ?? startDetached)(
        path.join(
          process.env.SystemRoot ?? 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe',
        ),
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          this.file('apply.ps1'),
          ...applyArgs({
            installSh,
            version,
            from,
            installBase: this.installBase,
            updateDir: this.updateDir,
          }),
        ],
      );
      await this.writeFileAtomic('apply.pid', String(pid));
      return;
    }
    const launched = await this.run('systemd-run', [
      '--user',
      '--collect',
      `--unit=${unitName(version)}`,
      '/bin/sh',
      this.file('apply.sh'),
      ...applyArgs({
        installSh,
        version,
        from,
        installBase: this.installBase,
        updateDir: this.updateDir,
      }),
    ]);
    if (launched.code !== 0) throw new Error(`systemd-run failed: ${launched.stderr}`);
  }

  /** Nothing has touched the running version, so it simply carries on. */
  private async fail(version: string, reason: UpdateFailure, detail: string): Promise<void> {
    this.deps.log.error(`update to ${version} failed (${reason}): ${detail}`);
    const failed: UpdateStatus = {
      state: 'failed',
      version,
      from: this.deps.currentVersion,
      reason,
      detail: shortDetail(detail),
    };
    try {
      await rm(path.join(this.updateDir, version), { recursive: true, force: true });
      await rm(this.file('pending.json'), { force: true });
      await rm(this.file('apply.pid'), { force: true });
      await this.writeFileAtomic('last.json', JSON.stringify(failed));
    } catch (err) {
      this.deps.log.error(`update: cleaning up after a failure: ${errorText(err)}`);
    }
    this.memory = failed;
    this.tell(failed);
  }

  private stage(version: string, stage: UpdateStage): void {
    const running: UpdateStatus = {
      state: 'running',
      version,
      from: this.deps.currentVersion,
      stage,
    };
    this.memory = running;
    this.tell(running);
  }

  /** Nobody listening must never cost the update. */
  private tell(s: UpdateStatus): void {
    try {
      this.deps.emit(s);
    } catch (err) {
      this.deps.log.warn(`update: telling clients: ${errorText(err)}`);
    }
  }

  private file(name: string): string {
    return path.join(this.updateDir, name);
  }

  /** Replaced in one step: the apply script and a restarted service must never see half a file. */
  private async writeFileAtomic(name: string, text: string): Promise<void> {
    await mkdir(this.updateDir, { recursive: true });
    const target = this.file(name);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, text);
      await replaceFile(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  private readLast(): UpdateStatus | undefined {
    return this.readJson('last.json', LastSchema);
  }

  private readPending(): Pending | undefined {
    return this.readJson('pending.json', PendingSchema);
  }

  /** A file that is missing, or that can't be used: a service must start whatever it finds. */
  private readJson<T>(name: string, schema: z.ZodType<T>): T | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file(name), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.warnOnce(name, errorText(err));
      }
      return undefined;
    }
    const result = schema.safeParse(parsed);
    if (result.success) return result.data;
    this.warnOnce(name, 'not what this version expects');
    return undefined;
  }

  private warnOnce(name: string, why: string): void {
    if (this.warned.has(name)) return;
    this.warned.add(name);
    this.deps.log.warn(`update: ignoring ${name}: ${why}`);
  }

  private async readSkipped(): Promise<SkippedStep[]> {
    let text: string;
    try {
      text = await readFile(this.file('skipped'), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const steps = new Set<SkippedStep>();
    for (const line of text.split('\n').map((l) => l.trim())) {
      if (line === '') continue;
      const step = SkippedStepSchema.safeParse(line);
      if (step.success) steps.add(step.data);
      else this.deps.log.warn(`update: a skipped step nobody knows: ${line}`);
    }
    return [...steps];
  }

  /**
   * Every folder here is a download, of this update or of one that never got to
   * clean up. Files stay: `sh` is still reading `apply.sh`.
   */
  private async removeDownloads(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.updateDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await rm(this.file(entry.name), { recursive: true, force: true });
      }
    }
  }
}

/** What the service needs of an updater; the mock service passes its own. */
export type Updater = Pick<MachineUpdater, 'supported' | 'status' | 'start' | 'reconcile'>;

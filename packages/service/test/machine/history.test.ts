import { DatabaseSync } from 'node:sqlite';
import {
  MACHINE_HISTORY_MINUTES,
  MachineHistorySchema,
  type MachineStats,
} from '@threadgarden/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/history/migrations.js';
import { MachineHistoryRecorder } from '../../src/machine/history.js';

const MIN = 60_000;
const DAY = MACHINE_HISTORY_MINUTES;
/** The minute every test starts in. */
const M = 29_000_000;

const opened: DatabaseSync[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) if (db.isOpen) db.close();
});

const rig = () => {
  const db = new DatabaseSync(':memory:');
  opened.push(db);
  migrate(db);
  const clock = { now: M * MIN };
  const onError = vi.fn();
  /** A recorder on this database; another one is the service started again. */
  const start = () => new MachineHistoryRecorder(db, { now: () => clock.now, onError });
  /** What the sampler would read now, in percent. */
  const reading = (
    ram: number,
    cpu: number | null = 10,
    disk: number | null = 50,
  ): MachineStats => ({
    at: clock.now,
    memory: { total: 2000, used: 20 * ram },
    cpu: { percent: cpu, cores: 8 },
    disk: disk === null ? null : { total: 500, free: 500 - 5 * disk },
    uptime: 3600,
  });
  const rows = () => db.prepare('SELECT * FROM machine_history ORDER BY minute').all();
  const minutes = () => rows().map((r) => r.minute);
  return { db, clock, onError, start, reading, rows, minutes };
};

describe('MachineHistoryRecorder', () => {
  it('writes a minute once it has ended', () => {
    const { clock, start, reading, rows } = rig();
    const recorder = start();
    recorder.add(reading(40, null, 60));
    clock.now += 20_000;
    recorder.add(reading(70, 10, null));
    clock.now += 39_999;
    recorder.add(reading(55, 31, 61));
    expect(rows()).toEqual([]);
    clock.now += 1;
    recorder.add(reading(30));
    expect(rows()).toEqual([{ minute: M, ram: 70, cpu: 21, disk: 61 }]);
  });

  it('writes after every reading while RAM is at 90 % or more', () => {
    const { clock, start, reading, rows } = rig();
    const recorder = start();
    recorder.add(reading(89, 10));
    expect(rows()).toEqual([]);
    clock.now += 10_000;
    recorder.add(reading(90, 20));
    expect(rows()).toEqual([{ minute: M, ram: 90, cpu: 15, disk: 50 }]);
    clock.now += 10_000;
    recorder.add(reading(97, 60, 51));
    expect(rows()).toEqual([{ minute: M, ram: 97, cpu: 30, disk: 51 }]);
    // The next minute too, beside the one that ended.
    clock.now += MIN;
    recorder.add(reading(98, 40));
    expect(rows()).toEqual([
      { minute: M, ram: 97, cpu: 30, disk: 51 },
      { minute: M + 1, ram: 98, cpu: 40, disk: 50 },
    ]);
  });

  it('keeps what a service killed in this minute wrote', () => {
    const { clock, start, reading, rows } = rig();
    start().add(reading(99, 80, 60));
    // Out of memory: the service is killed, and starts again seconds later.
    clock.now += 20_000;
    const recorder = start();
    recorder.add(reading(35, null, null));
    expect(recorder.read().ram.at(-1)).toBe(99);
    clock.now += MIN;
    recorder.add(reading(36));
    expect(rows()).toEqual([{ minute: M, ram: 99, cpu: 80, disk: 60 }]);
  });

  it('loses nothing to a clock that is wrong for a while', () => {
    const { db, clock, start, reading } = rig();
    const put = db.prepare('INSERT INTO machine_history (minute, ram) VALUES (?, 50)');
    for (let minute = M - 60; minute < M; minute++) put.run(minute);
    // It crashed, and has no battery for its clock: that is set only once the network is there.
    // Or it is set wrong, and far ahead.
    for (const wrong of [M - 3 * DAY, M - 30 * DAY, M + 3 * DAY]) {
      clock.now = wrong * MIN;
      const recorder = start();
      for (let i = 0; i < 3; i++) {
        recorder.add(reading(95));
        clock.now += MIN;
      }
      clock.now = M * MIN;
      recorder.add(reading(40));
      // The hour before the crash is still there.
      expect(recorder.read().ram.slice(-62)).toEqual([null, ...Array(60).fill(50), 40]);
    }
  });

  it('is cleaned once it holds two days, of all but the last 24 hours', () => {
    const { db, clock, start, reading, minutes } = rig();
    const put = db.prepare('INSERT INTO machine_history (minute, ram) VALUES (?, 50)');
    const kept = [M - DAY + 2, M - 90, M - 1];
    // The first is just too old by the end of this, the last two are from when the clock was ahead.
    const others = [M - DAY + 1, M + 60, M + 90];
    for (const minute of [...kept, ...others]) put.run(minute);
    for (let i = 1; i < 2 * DAY - 6; i++) put.run(M - 2 * DAY - i);
    const recorder = start();
    recorder.add(reading(40));
    clock.now += MIN;
    recorder.add(reading(40));
    expect(minutes()).toHaveLength(2 * DAY);
    clock.now += MIN;
    recorder.add(reading(40));
    expect(minutes()).toEqual([...kept, M, M + 1]);
  });

  it('answers 1440 minutes, null where nothing was recorded', () => {
    const { clock, start, reading } = rig();
    const recorder = start();
    recorder.add(reading(40, 10, 60));
    clock.now += 3 * MIN;
    recorder.add(reading(41, null, null));
    clock.now += 2 * MIN;
    recorder.flush();
    // Asked by a service started later, with nothing read yet.
    const answer = start().read();
    expect(MachineHistorySchema.parse(answer)).toEqual(answer);
    expect(answer.from).toBe((M + 5 - (DAY - 1)) * MIN);
    for (const part of [answer.ram, answer.cpu, answer.disk]) expect(part).toHaveLength(DAY);
    // The last entry is the current minute, five after the first reading's.
    expect(answer.ram.slice(-7)).toEqual([null, 40, null, null, 41, null, null]);
    expect(answer.cpu.slice(-7)).toEqual([null, 10, null, null, null, null, null]);
    expect(answer.disk.slice(-7)).toEqual([null, 60, null, null, null, null, null]);
    expect(answer.ram.filter((r) => r !== null)).toEqual([40, 41]);
  });

  it('leaves out of the answer what is not of the last 24 hours', () => {
    const { clock, start, reading, minutes } = rig();
    const recorder = start();
    recorder.add(reading(40));
    recorder.flush();
    clock.now += (DAY - 1) * MIN;
    expect(recorder.read().ram[0]).toBe(40);
    clock.now += MIN;
    expect(recorder.read().ram.filter((r) => r !== null)).toEqual([]);
    // Set back before the first reading: that one is in the future now.
    clock.now = (M - 1) * MIN;
    expect(recorder.read().ram.filter((r) => r !== null)).toEqual([]);
    expect(minutes()).toEqual([M]);
  });

  it('answers with the readings of a minute not written yet', () => {
    const { clock, start, reading, rows } = rig();
    const recorder = start();
    recorder.add(reading(40, 10));
    clock.now += 10_000;
    recorder.add(reading(60, 30));
    expect(recorder.read().ram.at(-1)).toBe(60);
    expect(recorder.read().cpu.at(-1)).toBe(20);
    // It has ended, but is written only with the next reading: no gap meanwhile.
    clock.now += 55_000;
    expect(rows()).toEqual([]);
    expect(recorder.read().ram.slice(-2)).toEqual([60, null]);
  });

  it('writes the running minute on flush', () => {
    const { start, reading, rows } = rig();
    const recorder = start();
    recorder.flush();
    expect(rows()).toEqual([]);
    recorder.add(reading(40, 10, 60));
    recorder.flush();
    expect(rows()).toEqual([{ minute: M, ram: 40, cpu: 10, disk: 60 }]);
  });

  it('survives a write that fails and logs it once', () => {
    const { db, start, reading, onError } = rig();
    const recorder = start();
    db.close();
    recorder.add(reading(95));
    recorder.add(reading(96));
    recorder.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('logs a failing write again once one has worked in between', () => {
    const { db, start, reading, onError, rows } = rig();
    const recorder = start();
    const fail = () => {
      db.exec('ALTER TABLE machine_history RENAME TO taken_away');
      recorder.add(reading(95));
      recorder.add(reading(95));
      db.exec('ALTER TABLE taken_away RENAME TO machine_history');
    };
    fail();
    expect(onError).toHaveBeenCalledTimes(1);
    recorder.add(reading(95));
    expect(rows()).toHaveLength(1);
    fail();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('has its table also when another branch took its migration number', () => {
    const { db, start, reading, minutes } = rig();
    // The steps are all counted as run, but the one at its place was another branch's.
    db.exec('DROP TABLE machine_history');
    migrate(db);
    const recorder = start();
    recorder.add(reading(40));
    recorder.flush();
    migrate(db); // at the next start: nothing is lost
    expect(minutes()).toEqual([M]);
  });
});

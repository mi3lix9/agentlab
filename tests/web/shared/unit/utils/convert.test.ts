import { describe, expect, it } from 'vitest';
import type { Convert } from '@agentlab/core/hub-parts';
import { convertLine, fsLine } from '@/shared/utils/convert';
import { dateLabel } from '@/shared/utils/format';

const GB = 2 ** 30;
const of = (c: Partial<Convert>): Convert => ({
  disk: 'sara-example-com',
  state: 'copying',
  at: 0,
  why: '',
  data: 27 * GB,
  running: true,
  ...c,
});

describe('convertLine', () => {
  it('words each state as agentctl status does', () => {
    expect(convertLine(of({ state: 'starting' }))).toEqual({ text: 'Starting', value: null, stuck: false });
    expect(convertLine(of({ copied: 11.4 * GB, eta: 360, fresh: true, passes: 1 }))).toEqual({
      text: 'Copying 42% · 11 of 27 GB · ~6 min left',
      value: 42,
      stuck: false,
    });
    expect(convertLine(of({ copied: 1.2 * GB, fresh: false, passes: 2 })).text).toBe(
      'Catching up (pass 2) · 1.2 GB so far',
    );
    expect(convertLine(of({ state: 'waiting', busy: ['sara'] })).text).toBe(
      'Copied · switches when its agents are idle (sara mid-turn)',
    );
    expect(convertLine(of({ state: 'waiting' })).value).toBe(100);
    expect(convertLine(of({ state: 'switching' })).text).toBe('Switching (back in seconds)');
    expect(convertLine(of({ state: 'paused', why: 'the copy ran too long' }))).toEqual({
      text: 'Paused: the copy ran too long',
      stuck: true,
    });
    expect(convertLine(of({ state: 'blocked', why: 'btrfs-progs' })).text).toBe(
      'Waiting for btrfs-progs · the next update installs it',
    );
  });

  it('never claims 100% before the copy is done, and says when a job died under it', () => {
    expect(convertLine(of({ copied: 30 * GB, fresh: true })).value).toBe(99);
    expect(convertLine(of({ copied: 0, fresh: true })).text).toBe('Copying 0% · 0 of 27 GB');
    expect(convertLine(of({ state: 'waiting', running: false }))).toEqual({
      text: 'Stopped (interrupted): the next update or apply resumes it',
      stuck: true,
    });
    expect(convertLine(of({ state: 'paused', why: 'x', running: false })).text).toBe('Paused: x'); // a paused job has no unit
  });
});

describe('fsLine', () => {
  const disk = { size: 60 * GB, used: 20 * GB, avail: 40 * GB };

  it('says each disk filesystem: ext4, converting, btrfs and when it became btrfs', () => {
    expect(fsLine({ ...disk, fs: 'ext4' })).toBe('ext4');
    expect(fsLine({ ...disk, fs: 'ext4' }, of({ copied: 11.4 * GB, eta: 360, fresh: true }))).toBe(
      'ext4 → btrfs · Copying 42% · 11 of 27 GB · ~6 min left',
    );
    expect(fsLine({ ...disk, fs: 'btrfs' })).toBe('btrfs'); // made btrfs
    expect(fsLine({ ...disk, fs: 'btrfs', converted: 1_764_600_000_000 })).toBe(
      `btrfs ✓ converted ${dateLabel(1_764_600_000_000)}`,
    );
    expect(fsLine(disk)).toBeNull(); // an older watcher: not known
  });
});

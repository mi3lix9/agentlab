// Hands-off ext4 -> btrfs conversion of an agent disk: `apply` starts it as a background job and goes on, and nobody has
// to do anything else. The job (`agentctl storage convert <disk>`, run as the transient unit agentlab-convert-<disk> at
// idle disk and CPU priority) copies the disk into a new btrfs image while everything runs, and swaps the images only
// while the disk's agents are idle, stopping them just for the seconds the last changes and the remount take: no T3
// turn is cut off.
//
// Its state (<data>/state/convert-<disk>.json) moves along CONVERT; each move but to starting is an event on the hub's
// feed:
//   starting   -> copying    apply launched the job (it checks the job came up, and says so)
//              -> blocked
//              -> paused     the job never came up: why is the unit's last words
//   copying    -> waiting    the bulk is copied; the agents are waited for
//              -> paused     no room above the host's reserve, or the copy failed: why is kept
//   waiting    -> switching  every agent on the disk idle: the last changes, then the swap
//              -> copying    still busy after CATCH_UP_S: another pass keeps the last changes small
//              -> paused
//   switching  -> done       the btrfs image took the ext4 one's place
//              -> paused     anything before the swap leaves the ext4 disk as it was
//   paused     -> starting   the next apply (or the hub's Retry) starts the job again; the copy so far is resumed
//              -> copying    the job run by hand
//              -> blocked    a tool the conversion runs is missing (btrfs-progs): nothing starts
//   blocked    -> copying    the next apply or update installed it and starts the job again
//   done        final
// The host keeps its reserve ([storage] host_reserve) throughout. While a pass copies, the state file also holds how far
// it got (copied, rate, eta, pass), every PROGRESS_S; while waiting, which agents are mid-turn (busy).
import { convertWords } from '@agentlab/core/convert-rules';
import { dirname, resolve } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { machine } from '@/core/utils/machine.ts';
import { CHECKOUT, self } from '@/core/util.ts';
import type { Unit } from './disks.ts';

export type State = 'starting' | 'copying' | 'waiting' | 'switching' | 'paused' | 'blocked' | 'done';
export const CONVERT = machine<State>('conversion', {
  starting: ['copying', 'blocked', 'paused'],
  copying: ['waiting', 'paused'],
  waiting: ['switching', 'copying', 'paused'],
  switching: ['done', 'paused'],
  paused: ['starting', 'copying', 'blocked'],
  blocked: ['copying'],
  done: [],
});
// everything: hardlinks, ACLs, extended attributes, sparse files; progress2: the pass's bytes so far on stdout
export const COPY = ['rsync', '-aHAXS', '--numeric-ids', '--info=progress2'];
// The commands the conversion runs that a host may lack, and their packages (all in preflight.BASE).
export const TOOLS: Record<string, string> = {
  'mkfs.btrfs': 'btrfs-progs',
  btrfs: 'btrfs-progs',
  rsync: 'rsync',
  chattr: 'e2fsprogs',
};
// The idle I/O class needs BFQ, which WSL's disks don't use; these keep a live pass gentle anyway: the job's page
// cache capped, and its rate capped. The last pass, with the agents stopped, runs uncapped.
export const CACHE = '2G';
export const CACHE_MAX = '3G'; // its page cache is given back above CACHE; this only stops a runaway
export const LIVE_RATE = ['--bwlimit=100m'];
export const COPY_FOR_S = 12 * 3600;
export const WATCH_S = 5; // how often a copy checks the host's free space against its reserve
export const IDLE_POLL_S = 60;
export const CATCH_UP_S = 3600; // agents busy this long: another live pass, so the stopped one stays short
export const WAIT_FOR_S = 7 * 86400; // agents never idle for a week: paused, tried again on a later apply
export const PROGRESS_S = 10; // how often a pass saves how far it got
export const LAUNCH_WAIT_S = 10; // how long apply waits to see the job come up

export interface Progress {
  state: State;
  at: number;
  why: string;
  data: number; // bytes on the ext4 disk when the copy began
  started: number;
  copied?: number; // bytes this pass copied so far (rsync's count, before compression)
  rate?: number; // bytes/s lately
  eta?: number; // s left, 0 unknown
  passes?: number; // this pass's number: 1 the bulk copy, more the catch-up passes
  fresh?: boolean; // this pass started on an empty image: copied / data is how far it is
  busy?: string[]; // while waiting: the agents mid-turn
}

export interface Launch {
  disk: string;
  started: boolean;
  why: string;
}

export function unitName(disk: string): string {
  return `agentlab-convert-${disk}`;
}

export function pathOf(cfg: Cluster, disk: string): string {
  return `${cfg.data}/state/convert-${disk}.json`;
}

// The one line `agentctl status` and doctor print (the hub words it the same way, in core); '' once done.
export function line(p: Progress, running: boolean): string {
  const words = convertWords(p, running, {
    interrupted: 'the next agentctl apply resumes it',
    paused: ' · sudo agentctl apply retries',
    blocked: ' · sudo agentctl update installs it',
  });
  return words.text ? `ext4 → btrfs · ${words.text}` : '';
}

// What a move to `state` tells the hub's feed (no event for a move to starting: apply says whether it came up).
export function moveEvent(
  disk: string,
  state: Exclude<State, 'starting'>,
  why: string,
): { title: string; detail: string; ok: boolean } {
  const titles: Record<Exclude<State, 'starting'>, string> = {
    copying: `${disk} disk: copying to btrfs (in the background, nothing stops)`,
    waiting: `${disk} disk: copied; switches to btrfs the next time its agents are idle`,
    switching: `${disk} disk: switching to btrfs (its agents are idle; back in seconds)`,
    paused: `${disk} disk: btrfs conversion paused`,
    blocked: `${disk} disk: btrfs conversion waits for ${why} (not installed yet; nothing was copied)`,
    done: `${disk} disk is btrfs now`,
  };
  const fix = 'the next agentctl update or apply installs it, then the copy starts by itself';
  return { title: titles[state], detail: state === 'blocked' ? fix : why, ok: state !== 'paused' };
}

// The job in its own unit: in the agents' slice at idle priority, its page cache capped.
export function launchCommand(disk: string, configPath: string): string[] {
  return [
    'systemd-run',
    '--unit',
    unitName(disk),
    '--collect',
    '-p',
    'IOSchedulingClass=idle',
    '-p',
    'Nice=19',
    '-p',
    'Slice=agentlab.slice',
    '-p',
    `MemoryHigh=${CACHE}`,
    '-p',
    `MemoryMax=${CACHE_MAX}`,
    '-p',
    'MemorySwapMax=0',
    `--setenv=AGENTLAB_CHECKOUT=${CHECKOUT}`,
    ...self(),
    '--config',
    resolve(configPath),
    'storage',
    'convert',
    disk,
  ];
}

// Why a job that should have run did not: systemd-run's error, else the end of the unit's journal.
export function lastWords(disk: string, launchOut: string, log: string): string {
  const said = `${launchOut}\n${log}`.split('\n').filter((x) => x.trim() && !x.includes('No entries'));
  return said.slice(-3).join(' / ').slice(-300) || `it exited at once (journalctl -u ${unitName(disk)})`;
}

// rsync's --info=progress2 lines ('  1,234,567  42%  10.5MB/s  0:01:23 (xfr#9, to-chk=1/20)', \r-ended): the bytes so
// far, or null for a line that says none.
export function progressBytes(lineText: string): number | null {
  const head = lineText.trim().split(/\s+/)[0] ?? '';
  const digits = head.replaceAll(',', '').replaceAll('.', '');
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

// The new btrfs image (<image>.btrfs), mounted beside the disk (<mount>.btrfs) while it is filled.
export interface Stage {
  name: string;
  old: string;
  src: string;
  image: string;
  mount: string;
  host: string;
}

export function stageOf(u: Unit): Stage {
  return {
    name: u.name,
    old: u.image,
    src: u.mount,
    image: `${u.image}.btrfs`,
    mount: `${u.mount}.btrfs`,
    host: dirname(u.image),
  };
}

// The rsync command filling the new image: with `del` the exact last pass (nothing writes now), else a live one.
export function copyCommand(s: Stage, del: boolean): string[] {
  return [...COPY, ...(del ? ['--delete'] : LIVE_RATE), `${s.src}/`, `${s.mount}/`];
}

// A copy run: the rsync process the job watches.
export interface CopyProcess {
  exited: Promise<number>;
  kill(): void;
  lines(onLine: (text: string) => void): Promise<void>; // stdout, line by line (\r or \n)
  errors(): Promise<string>; // stderr's last lines
}

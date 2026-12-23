// What the daily `deps-upgrade` job's run is made of, without touching a file or a program: its environment and
// results, the sandbox's command line, and the words of its event. The job itself is upgrade.service.ts (see there).
import { basename, dirname, join } from 'node:path';
import { flakeWords } from '@agentlab/core/host';
import { plural } from '@agentlab/core/text-rules';
import type { FsError } from '@agentlab/platform/io/errors';
import { errorText } from '@agentlab/platform/utils/text';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import type { Ran } from '@/core/run.ts';
import type { Flake, Verdict } from '@/features/deps/machine.ts';
import type { DepsRunFailed } from '@/features/deps/errors.ts';
import type { Sources } from './sources.ts';

export interface DepsEnv {
  release: string; // the deployed release (agentctl's `current` link): the run's base, its overlay.ts, Bun's release key
  dir: string; // <data>/state/deps: overlay, held.json, status.json, run.json, the base, scratch, candidate Buns
  sources: Sources;
  bun: string; // the Bun running now
  valkey: string; // a valkey-server for the tests that run on a real Valkey (missing: those tests skip)
  now?: () => number; // epoch ms
  step?: (text: string) => void; // what it is doing now, for the job's log
}

export interface Candidate {
  kind: 'npm' | 'bun' | 'image' | 'build';
  name: string;
  from: string;
  to: string;
}

export const named = (set: readonly Candidate[]): string => set.map((c) => `${c.name} ${c.to}`).join(', ');

export type Outcome = { ok: true; verdict: Verdict } | { ok: false; check: string; log: string };

export const key = (c: Candidate): string => `${c.kind}:${c.name}`;
export const tail = (text: string): string => text.trim().split('\n').slice(-80).join('\n');

const TAIL_LINES = 20;
const TAIL_WIDTH = 240;
const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

// The end of a failed check's output for the job's log, without colors or blanks, each line cut short: the lines up to
// the first failed test (Bun prints why it failed just above it, and only its name in the summary), else the last lines.
export function outputTail(text: string): string[] {
  const lines = text
    .replace(COLOR, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const failed = lines.findIndex((l) => l.startsWith('(fail) '));
  return lines
    .slice(0, failed === -1 ? lines.length : failed + 1)
    .slice(-TAIL_LINES)
    .map((l) => (l.length > TAIL_WIDTH ? `${l.slice(0, TAIL_WIDTH)}…` : l));
}

// versions.json: {images: {name: image reference}, builds: {name: version}}.
export interface Versions {
  images: Record<string, string>;
  builds: Record<string, string>;
}

// The pins in the text of a versions.json (none when it has none).
export function versionsFrom(text: string | undefined): Versions {
  const got = text === undefined ? {} : (JSON.parse(text) as Partial<Versions>);
  return { images: got.images ?? {}, builds: got.builds ?? {} };
}

// Where the run's base is: the deployed release's tree with the accepted overlay applied.
export const baseTree = (env: DepsEnv): string => join(env.dir, 'base');

// Where the sandbox sees the scratch copy, the Bun it runs and the Valkey its queue tests start: bound there, as the
// sandbox has a / of its own, without the data folder they live in.
export const SANDBOX_SCRATCH = '/run/deps-check';
export const SANDBOX_BUN = '/run/deps-bun';
export const SANDBOX_VALKEY = '/run/deps-valkey';
export const SANDBOX_QUEUE = '/tmp/deps-queue.sock'; // in the unit's own /tmp
// Bun's package cache of the run (in env.dir, gone when the run ends): the installs fill it with the network, and the
// sandbox, which has none, installs from it (the companion template's test installs its own packages from its lock).
export const CACHE = 'bun-cache';
export const SANDBOX_CACHE = '/run/deps-bun-cache';

// A check is a guest on the host: in the agents' pool, capped, never swapping it out, and stopped when it runs long
// (an uncapped `bun test` once took 28 GB and froze it; tests run one app or package at a time).
export const LIMITS = ['MemoryHigh=2560M', 'MemoryMax=3G', 'MemorySwapMax=0', 'CPUWeight=20'];
export const SANDBOX_LIMITS = ['Slice=agentlab.slice', ...LIMITS, 'RuntimeMaxSec=900'];
export const INSTALL_MS = 30 * MINUTE_MS;

// The install, which needs the network: capped as a scope of its own in the agents' pool.
// The units a run's checks run in, named so only one of each runs and a new run stops what a killed one left running.
export const INSTALL_UNIT = 'agentlab-deps-install';
export const CHECK_UNIT = 'agentlab-deps-check';

export function capped(argv: readonly string[], limitMs = INSTALL_MS): string[] {
  return [
    'systemd-run',
    '--quiet',
    '--scope',
    `--unit=${INSTALL_UNIT}`,
    '--collect',
    '--slice=agentlab.slice',
    ...[...LIMITS, `RuntimeMaxSec=${limitMs / SECOND_MS}`].flatMap((p) => ['-p', p]),
    ...argv,
  ];
}

// A Valkey of the unit's own on a socket in its /tmp, started before Bun; it stops with the unit.
const START_QUEUE =
  `${SANDBOX_VALKEY}/valkey-server --port 0 --unixsocket ${SANDBOX_QUEUE} --save '' --appendonly no --dir /tmp ` +
  `--pidfile /tmp/deps-valkey.pid --daemonize yes >/dev/null && ` +
  `for _ in $(seq 50); do [ -S ${SANDBOX_QUEUE} ] && break; sleep 0.1; done; exec "$0" "$@"`;

// What the tests ask of root, as CI runs them: chown and chmod files of any owner, read and write root-only ones, run a
// program as another user (setpriv --reuid). Each is needed: without CAP_CHOWN, CAP_FOWNER or CAP_DAC_OVERRIDE a third of
// the folders fail, without CAP_SETUID and CAP_SETGID the launcher's tests of a caller who is not root.
const SANDBOX_CAPS = 'CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_SETUID CAP_SETGID';

// The only host folders a sandbox has (the rest of / is an empty folder, so nothing of the data folder, /opt, /mnt,
// /var or /run is there): the system, read-only.
const SANDBOX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];

// And of /etc only what programs need to run (users, name lookups, certificates, the dynamic linker, git's and the
// time zone's files), never the rest: a systemd `InaccessiblePaths` over a secret does not hold against root's
// CAP_DAC_OVERRIDE, so what the sandbox must not read is not put there. `-`: missing on a host is fine.
const SANDBOX_ETC = [
  'passwd',
  'group',
  'nsswitch.conf',
  'hosts',
  'resolv.conf',
  'localtime',
  'timezone',
  'os-release',
  'protocols',
  'services',
  'shells',
  'mime.types',
  'alternatives',
  'ld.so.cache',
  'ld.so.conf',
  'ld.so.conf.d',
  'ca-certificates.conf',
  'ssl/certs',
  'gitconfig',
];

// What else a sandbox shuts out: privileges, the kernel, other processes, devices, personalities, namespaces, system
// calls beyond a service's, and sockets but the loopback and unix ones the tests use. (RestrictSUIDSGID stays off: the
// file tests make setgid folders. @pkey: Node, which installs run for package scripts, takes a memory protection key.)
const SANDBOX_HARDENING = [
  'NoNewPrivileges=yes',
  'ProtectKernelTunables=yes',
  'ProtectKernelModules=yes',
  'ProtectKernelLogs=yes',
  'ProtectControlGroups=yes',
  'ProtectProc=invisible',
  'ProcSubset=pid',
  'PrivateDevices=yes',
  'LockPersonality=yes',
  'RestrictNamespaces=yes',
  'SystemCallFilter=@system-service @pkey',
  'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
];

// A check in a sandbox: root as in CI (the tests chown to the agent's uid and write root-only files, which a user of
// its own can't), but in a / of its own (`root`, an empty folder) holding only the read-only system, the scratch copy,
// Bun and Valkey, with no network, no write outside the scratch copy, only the capabilities the tests need and a
// memory cap. Root there reads all of what it has, so the data folder, secrets, state and the Docker and systemd
// sockets are what it must not have. `bun` (on PATH too, for the scripts that call it) and `cwd` (relative to the
// scratch copy) as the sandbox sees them; with `valkey` (a valkey-server), a Valkey of its own for the tests that need one,
// with `cache` (a folder of the run's), Bun's package cache for the tests that install packages (it writes there).
export function sandboxed(
  root: string,
  scratch: string,
  bun: string,
  cwd: string,
  args: readonly string[],
  valkey = '',
  cache = '',
): string[] {
  const queue = valkey
    ? ['-p', `BindReadOnlyPaths=${dirname(valkey)}:${SANDBOX_VALKEY}`, '-E', `AGENTLAB_TEST_QUEUE=${SANDBOX_QUEUE}`]
    : [];
  const packages = cache
    ? ['-p', `BindPaths=${cache}:${SANDBOX_CACHE}`, '-E', `BUN_INSTALL_CACHE_DIR=${SANDBOX_CACHE}`]
    : [];
  return [
    'systemd-run',
    `--unit=${CHECK_UNIT}`,
    '--wait',
    '--pipe',
    '--collect',
    '-p',
    'PrivateNetwork=yes',
    '-p',
    'ProtectSystem=strict',
    '-p',
    'ProtectHome=yes',
    '-p',
    'PrivateTmp=yes',
    '-p',
    `RootDirectory=${root}`,
    ...SANDBOX_SYSTEM.flatMap((p) => ['-p', `BindReadOnlyPaths=${p}`]),
    '-p',
    'TemporaryFileSystem=/etc:ro',
    ...SANDBOX_ETC.flatMap((p) => ['-p', `BindReadOnlyPaths=-/etc/${p}`]),
    '-p',
    `CapabilityBoundingSet=${SANDBOX_CAPS}`,
    ...SANDBOX_HARDENING.flatMap((p) => ['-p', p]),
    ...SANDBOX_LIMITS.flatMap((p) => ['-p', p]),
    '-p',
    `BindPaths=${scratch}:${SANDBOX_SCRATCH}`,
    '-p',
    `BindReadOnlyPaths=${dirname(bun)}:${SANDBOX_BUN}`,
    ...queue,
    ...packages,
    '-p',
    `WorkingDirectory=${join(SANDBOX_SCRATCH, cwd)}`,
    '-E',
    'HOME=/tmp',
    '-E',
    `PATH=${SANDBOX_BUN}:/usr/local/bin:/usr/bin:/bin`,
    // systemd-run looks the program up outside the sandbox, where the bound path isn't
    '/usr/bin/env',
    ...(valkey ? ['sh', '-c', START_QUEUE] : []),
    join(SANDBOX_BUN, basename(bun)),
    ...args,
  ];
}

// What needs an install and a typecheck: the workspace's packages and Bun. The image and build pins are checked by
// the tests that read them (the stacks' renders) and, after the deploy, by agentctl's rollout and update, which roll a
// bad pin back and hold it.
export const checked = (c: Candidate): boolean => c.kind === 'npm' || c.kind === 'bun';

// What a failed command said, or that it said nothing.
export function why(ran: Ran): string {
  return tail(ran.out) || `exited with code ${ran.code} and printed nothing`;
}

// What a failed run step says: an I/O failure by the error that caused it, any other by its own words.
export const failureText = (error: DepsRunFailed | FsError): string =>
  error._tag === 'FsError' ? errorText(error.cause) : error.message;

export const testName = (folder: string): string => `tests (${folder})`;

// A folder with more test files than this runs as one test run per feature folder in it (tests/backend holds a feature
// folder each), never all in one process: a whole app's suite in one run outgrows its time and memory cap.
export const SPLIT_OVER_FILES = 12;

// The release commit's own dependency files, kept in BASE by the launcher's overlay.ts when it applied the overlay.
export const BASE = '.deps-base';
// This install's own pins in env.dir, which the launcher's overlay.ts keeps and applies to every release and base.
export const PINS = 'pins.json';

export const RUN = 'run.json';
export const LOCK = 'run.lock';
// the base, the copy under check, what passed last, the packages they were installed from
export const WORK = ['base', 'scratch', 'passing', CACHE] as const;
// what the job left when CI decided (its git, branches' files and lease): gone once a run here starts
export const LEFTOVERS = ['git', 'tried', 'control', 'based', 'lease.json'];

export interface Report {
  upgraded: Candidate[];
  held: (Candidate & { check: string })[];
  deferred: Candidate[]; // past the cap on tries alone or the run's time: tried at the next run
  flakes: Flake[]; // test failures that were not an upgrade's: bugs to fix
}

// Where a call left the run: ended with its report, or joined to the run another process moves.
export type Advanced = { report: Report } | { joined: string };

export function depsTitle(report: Report): string {
  const taken = report.upgraded.length;
  const held = report.held.length;
  const flakes = report.flakes.length;
  const flaky = flakes ? `, ${plural(flakes, 'flaky check')} to fix` : '';
  const later = report.deferred.length;
  if (!taken && !held && later) return `${later} left for the next run${flaky}`;
  if (!taken && !held) return `Dependencies up to date${flaky}`;
  if (!held) return `${plural(taken, 'dependency', 'dependencies')} upgraded${flaky}`;
  if (!taken) return `${held} held back, none upgraded${flaky}`;
  return `${taken} upgraded, ${held} held back${flaky}`;
}

export function depsDetail(report: Report, notes: readonly string[] = []): string {
  const words = named(report.upgraded);
  const holds = report.held.map((h) => `${h.name} ${h.to} (${h.check})`).join(', ');
  const flakes = flakeWords(report.flakes).join('; ');
  const later = named(report.deferred);
  return [
    words && `${words}, tested on this machine`,
    holds && `held back: ${holds}`,
    flakes && `not the upgrades': ${flakes}`,
    later && `next run: ${later}${notes.length ? ` (${notes.join('; ')})` : ''}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

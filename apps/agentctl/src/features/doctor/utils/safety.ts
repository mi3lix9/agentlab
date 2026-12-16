// What the safeguard checks work out from what the host said: zram, the trims, hung kernel tasks.
import type { Fact } from './fact.ts';
import { DUMPING, PF_EXITING } from './constants.ts';
import { size } from './host.ts';

export interface Swap {
  dev: string;
  kib: string;
}

// The zram swap the kernel has on (/proc/swaps; some kernels list it as /zram0), or undefined.
export function zramSwap(swaps: string | undefined): Swap | undefined {
  const line = (swaps ?? '').split('\n').find((l) => /^\/(dev\/)?zram\d+\s/.test(l));
  if (!line) return undefined;
  const [path = '', , kib = '0'] = line.trim().split(/\s+/);
  return { dev: path.replace(/^\/(dev\/)?/, ''), kib };
}

// `name` is the unit's name without .service; `algo` and `mmStat` come from the device's sysfs files.
export function zramFact(
  name: string,
  ours: boolean,
  swap: Swap | undefined,
  algo: string | undefined,
  mmStat: string | undefined,
): Fact {
  if (!swap) {
    return [
      'zram',
      false,
      `no zram swap is on (${name}.service is ${ours ? 'active' : 'not active'})`,
      `agentctl apply, or see journalctl -u ${name}`,
      'warning',
    ];
  }
  const algorithm = /\[([^\]]+)\]/.exec(algo ?? '')?.[1] ?? '?';
  const [stored = 0, compressed = 0] = (mmStat ?? '').trim().split(/\s+/).map(Number);
  return [
    'zram',
    ours,
    `${swap.dev}: ${size(Number(swap.kib) * 1024)} compressed swap on (${algorithm}), holding ${size(stored)} in ${size(compressed)}` +
      (ours ? '' : `, but not from ${name}.service`),
    'agentctl apply',
    'warning',
  ];
}

// The seconds of uptime in /proc/uptime's text.
export function uptimeOf(text: string | undefined): number {
  return Number((text ?? '0').split(' ')[0]);
}

// When the daily trim last ran (its log's first field) and how it went; under 2 days and ok is fine.
export function fstrimFact(
  name: string,
  timer: boolean,
  logPath: string,
  logText: string | undefined,
  uptimeS: number,
  nowS: number,
): Fact {
  const last = (logText ?? '').trim().split('\n').at(-1) ?? '';
  const m = /^(\d+) (ok|failed)/.exec(last);
  const agoH = m ? (nowS - Number(m[1])) / 3600 : Infinity;
  const ran = m
    ? `last ran ${Math.round(agoH)} h ago (${m[2]})`
    : `has not run yet (up ${Math.round(uptimeS / 60)} min; first run 30 min after boot)`;
  const ok = timer && (m ? m[2] === 'ok' && agoH < 48 : uptimeS < 3600);
  return [
    'fstrim',
    ok,
    `${name}.timer ${timer ? 'is active' : 'is NOT active'}: ${ran}`,
    `agentctl apply, or see journalctl -u ${name}.service and ${logPath}`,
    'warning',
  ];
}

// WSL: when the cache trim last ran (systemd's monotonic clock against the uptime) and the last release in its log.
export function cacheTrimFact(
  name: string,
  timer: boolean,
  ranUs: number,
  status: string,
  uptimeS: number,
  logPath: string,
  logText: string | undefined,
): Fact {
  const agoMin = Math.round((uptimeS - ranUs / 1e6) / 60);
  const last = (logText ?? '').trim().split('\n').at(-1) ?? '';
  const m = /^(\S+ \S+) cache (\d+) MB -> (\d+) MB/.exec(last);
  const released = m
    ? `last released ${Number(m[2]) - Number(m[3])} MB at ${m[1]} (cache ${m[2]} -> ${m[3]} MB)`
    : `no release logged yet in ${logPath}`;
  const ran = ranUs
    ? `last ran ${agoMin} min ago (exit ${status || '?'})`
    : `has not run since boot (up ${Math.round(uptimeS / 60)} min; first run 10 min after boot)`;
  const ok = timer && (ranUs ? agoMin <= 30 && status === '0' : uptimeS < 15 * 60);
  return [
    'cache-trim',
    ok,
    `${name}.timer ${timer ? 'is active' : 'is NOT active'}: ${ran}; ${released}`,
    `agentctl apply, or see journalctl -u ${name}.service`,
    'warning',
  ];
}

// [name, why] when a thread is in uninterruptible sleep while dying or dumping core: it never wakes; else null.
export function stuckThread(stat: string, wchan: string): [name: string, why: string] | null {
  const name = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
  const rest = stat
    .slice(stat.lastIndexOf(')') + 2)
    .split(/\s+/)
    .filter(Boolean);
  if (rest[0] !== 'D') return null;
  if (DUMPING.includes(wchan)) return [name, 'dumping core'];
  if (Number(rest[6]) & PF_EXITING) return [name, 'exiting'];
  return null;
}

// The container a process's cgroup file names, or ''.
export function containerIn(cgroup: string | undefined): string {
  const m = cgroup === undefined ? null : /(?:docker-|\/docker\/)([0-9a-f]{64})/.exec(cgroup);
  return m?.[1] ?? '';
}

// `docker ps -a --no-trunc --format '{{.ID}} {{.Names}}'` as {id: name}.
export function containerNames(listed: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const line of listed.split('\n')) {
    const at = line.indexOf(' ');
    if (at > 0) names.set(line.slice(0, at), line.slice(at + 1));
  }
  return names;
}

// One stuck task as the check words it: 'pid 100 qemu (dumping core, agent-demo)'.
export function stuckLine(pid: string, name: string, why: string, id: string, names: Map<string, string>): string {
  const where = id ? `, ${names.get(id) ?? `removed container ${id.slice(0, 12)}`}` : '';
  return `pid ${pid} ${name} (${why}${where})`;
}

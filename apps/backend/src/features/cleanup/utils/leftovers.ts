// What agentlab itself left on the host, found only by agentlab's own labels and names (nothing else on the machine is
// ever looked at): finished or long-running containers of checks (agentlab.check) and stopped containers of rendered stacks
// (agentlab.rendered) that a newer one replaced or whose stack is gone, agent networks (io.agentlab.cluster) of agents
// no longer in the cluster, agentlab's volumes and images nothing uses, the build cache past its cap, and agentctl's
// temporary folders. leftovers.service.ts looks and removes; this is how it reads Docker's answers.
import type { CleanupItem } from '@agentlab/core/host';

export const CHECK_HOURS = 6; // a check run lasts minutes; its containers (a killed run's still running) and volumes go after this
export const TEST_RUN_HOURS = 3; // a test run's container whose run (the pid in its name) is gone goes after this
export const LEFTOVER_HOURS = 24;
export const TEMP_DAYS = 2;
export const CHECK = 'agentlab.check';
export const RENDERED = 'agentlab.rendered';
export const NETWORK = 'io.agentlab.cluster'; // agentctl's label on the networks it makes, valued with the cluster's name
export const PROJECT = 'com.docker.compose.project';
export const SERVICE = 'com.docker.compose.service';
// agentctl's mkdtemp prefixes, a release's check runs, and the hub tests' folders
export const TEMP = /^(agentlab-(template|objects|merge|peek|release-run)|hub-test)-/;
export const DOCKER_OLD_HOURS = 24; // while the disk is above its warning level, build cache and unused untagged images this old go
export const FINISHED = new Set(['exited', 'dead', 'created']);

// The pid of the check run that made a test container (scripts/check.sh names it agentlab-check-tests-<pid>-<n>[-bun]).
export function testRunPid(name: string): number | undefined {
  const pid = /^agentlab-check-tests-(\d+)-\d+(-bun)?$/.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
}

export function rows(out: string): Record<string, string>[] {
  const got: Record<string, string>[] = [];
  for (const line of out.split('\n')) {
    try {
      const row = JSON.parse(line) as unknown;
      if (typeof row === 'object' && row !== null) got.push(row as Record<string, string>);
    } catch {
      continue;
    }
  }
  return got;
}

// Epoch ms from Docker's times ("2026-12-01T10:00:00.123456789Z", "2026-12-01 10:00:00 +0000 UTC"); 0 for its zero time.
export function epochMs(time: string | undefined): number {
  const t = (time ?? '')
    .trim()
    .replace(/ \+0000 UTC$/, 'Z')
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(t);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export function item(
  kind: CleanupItem['kind'],
  name: string,
  outcome: CleanupItem['outcome'],
  why: string,
): CleanupItem {
  return { kind, agent: '', name, outcome, why, bytes: 0 };
}

// The mount points of /proc/self/mounts' text.
export const mountPointsOf = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.split(' ')[1] ?? '')
    .filter(Boolean);

// What a failed removal says: the last line of its output.
export const refusal = (out: string): string => out.trim().split('\n').at(-1)?.slice(0, 200) ?? '';

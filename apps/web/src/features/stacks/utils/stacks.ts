import type { Container } from '@agentlab/core/hub-parts';
import { capitalize } from '@/shared/utils/format';
import { useRestart } from '@/shared/utils/restarting';

// What a Docker container's status line says, read for people.

export const isCompanionStack = (s: { role: string | null }) => !!s.role && s.role !== 'agent';

/** Docker's "Up 2 hours (healthy)" as "up 2 hours" and "healthy"; anything else (Exited (1) …) as it is. */
export function readStatus(c: Container): { uptime: string; health: string } {
  const m = /^Up (.+?)(?: \((?:health: )?([^)]+)\))?$/.exec(c.status);
  if (!m) return { uptime: c.status, health: '' };
  return { uptime: `up ${(m[1] ?? '').toLowerCase()}`, health: m[2] ?? '' };
}

const UNIT: Record<string, number> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86_400,
  week: 604_800,
  month: 2_592_000,
  year: 31_536_000,
};

/** Docker's uptime ("up 5 seconds", "up about a minute", "up 2 hours") in seconds, roughly; Infinity when not up. */
export function upFor(c: Container): number {
  const m = /^up (?:less than a second|(\d+|an?|about an?) (second|minute|hour|day|week|month|year))/.exec(
    readStatus(c).uptime,
  );
  if (!m) return Infinity;
  if (!m[2]) return 0;
  return (Number(m[1]) || 1) * (UNIT[m[2]] ?? 0);
}

/** A restart asked for here: back once it answers its health check again with a later start than before. */
export const useContainerRestart = (c: Container) =>
  useRestart(c.name, c.healthy && readStatus(c).health !== 'starting', -upFor(c));

/** Its health in a word: "restarting…" while a restart runs, "still down" when it isn't back in time. */
export function healthWord(c: Container, restart: ReturnType<typeof useContainerRestart>['state']): string {
  if (restart === 'restarting') return 'Restarting…';
  if (restart === 'down') return 'Still down';
  const { health } = readStatus(c);
  if (!c.healthy) return capitalize(health || c.state || 'down');
  return health === 'starting' ? 'Starting' : 'Healthy';
}

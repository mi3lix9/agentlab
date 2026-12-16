// What a comment's @mentions mean: a handle is one of the writer's own companions, their agent, or one of the cluster's
// people; the writer's agents that can't see the board are offered it in one tap.
import { roleAtLeast, type BoardRole, type Stage } from '@agentlab/core/docket-model';
import type { BoardRow } from '@/features/boards/index.ts';
import type { Asked } from './types.ts';

export const MAX_ASKED = 3; // companions one comment may start
export const STEERABLE: ReadonlySet<Stage> = new Set(['planning', 'working', 'reviewing', 'fixing']); // a chat of the run is at work

interface Candidates {
  mine: string[]; // the writer's agents
  companions: { agent: string; handle: string; name: string }[]; // those of the writer's agents
  person: string | undefined; // the cluster's person with this handle
}

// A handle as the writer means it: one of their own companions, their agent ('agent' when they have one, or its id), or
// a person.
export function resolveHandle(
  handle: string,
  { mine, companions, person }: Candidates,
): { asked?: Asked; person?: string } {
  const companion = companions.find((c) => c.handle === handle);
  if (mine.length && companion)
    return { asked: { agent: companion.agent, companion: companion.handle, name: companion.name } };
  if (mine.length && handle === 'agent' && mine.length === 1) {
    return { asked: { agent: mine[0] ?? '', companion: '', name: mine[0] ?? '' } };
  }
  if (person) return { person };
  if (mine.includes(handle)) return { asked: { agent: handle, companion: '', name: handle } };
  return {};
}

// Why the writer's agent can't be asked yet: only people on the board give their agents access, in one tap.
export function grantRefusal(a: Asked, board: BoardRow, role: BoardRole | undefined) {
  if (!role) {
    return {
      message: `${a.name} can’t see this board yet, and only people on it can give their agents access: ask one of its owners to add you.`,
    };
  }
  return {
    message: `${a.name} can’t see this board yet.`,
    offer: {
      kind: 'grant' as const,
      board: board.id,
      key: board.key,
      agent: a.agent,
      name: a.name,
      level: roleAtLeast(role, 'member') ? ('work' as const) : ('read' as const),
    },
  };
}

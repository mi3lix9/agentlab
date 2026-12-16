// What a board takes from Linear's team when it is connected: its key and its statuses.
import {
  BOARD_KEY,
  BOARD_KEY_MAX,
  HEX_COLOR,
  ROLE_TYPE,
  STATUS_ROLES,
  type StatusRole,
} from '@agentlab/core/docket-model';
import { capitalize } from '@agentlab/core/text-rules';
import { typeOf } from './states.ts';
import type { LinearStateRow } from './types.ts';

const SUFFIXED_KEY_BASE = BOARD_KEY_MAX - 2; // leaves room for a two-digit number after the team's key

// The nth candidate for a board's key from the team's (ENG, else ENG2…), as people know the team by it.
export function keyCandidate(team: string, n: number): string {
  const base = BOARD_KEY.test(team) && team.length <= SUFFIXED_KEY_BASE ? team : 'LIN';
  return n === 1 ? base : `${base}${n}`;
}

export interface StatusPlan {
  name: string;
  type: ReturnType<typeof typeOf>;
  color: string;
  role: StatusRole | null;
  linear: string;
}

// The statuses of the team's workflow: each Linear state a status, each role on the first state of its type (review on
// the second started one; a Review status of its own when the team has only one).
export function statusPlan(states: LinearStateRow[]): StatusPlan[] {
  const rows: StatusPlan[] = [...states]
    .sort((a, b) => a.position - b.position)
    .map((s) => ({
      name: s.name,
      type: typeOf(s.type),
      color: HEX_COLOR.test(s.color) ? s.color : '#bec2c8',
      role: null,
      linear: s.id,
    }));
  const taken = new Set<number>();
  for (const role of STATUS_ROLES) {
    const pick = rows.map((r, n) => ({ r, n })).find(({ r, n }) => r.type === ROLE_TYPE[role] && !taken.has(n));
    if (pick) {
      pick.r.role = role;
      taken.add(pick.n);
    } else {
      rows.push({
        name: role === 'review' ? 'Review' : capitalize(role),
        type: ROLE_TYPE[role],
        color: '#0f783c',
        role,
        linear: '',
      });
      taken.add(rows.length - 1);
    }
  }
  return rows;
}

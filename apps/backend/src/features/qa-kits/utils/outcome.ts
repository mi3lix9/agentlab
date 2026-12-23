// What a kit chat's turn means for its run.
import type { EndedBy, TurnState } from '@agentlab/t3';

// going: nothing to judge yet; cut: a T3 restart stopped it; none: it never ran
export type Outcome = 'going' | 'cut' | 'none' | 'stopped' | 'failed' | 'finished';

export function outcomeOf(state: TurnState, by: EndedBy): Outcome {
  if (state === 'running' || state === 'limit') return 'going'; // a usage limit's chat is continued by the resumer
  if (state === 'restart_cut') return 'cut';
  if (state === 'owner_stopped') return by === 'unsure' ? 'going' : 'stopped';
  return state;
}

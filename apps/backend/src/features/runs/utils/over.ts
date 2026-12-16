// How an over run is kept in runs.db's columns: where it can be taken back to, and why it is over and by whom.
import { RESUME_TO_OF, type Resumable, type ResumeTo, type Stage, type StopCause } from '@agentlab/core/docket-model';

// The stages a run is over in (a stopping one still has chats going).
export const OVER_STAGES: readonly Stage[] = ['stopping', 'stopped', 'failed', 'merged'];

const STOPPED_BY = 'stopped by ';

export function resumeToOf(resumable: Resumable): ResumeTo {
  return RESUME_TO_OF[resumable];
}

// From the run's stage and what ended it (facts.ended): a declined plan is its person's, a stop Docket's.
export function stopOf(stage: string, ended: string): { stopCause: StopCause; stopBy: string } {
  if (stage === 'failed') return { stopCause: 'failed', stopBy: 'agentlab' };
  if (stage !== 'stopping' && stage !== 'stopped') return { stopCause: '', stopBy: '' };
  if (ended === 'plan declined') return { stopCause: 'person', stopBy: '' };
  return { stopCause: 'docket', stopBy: ended.startsWith(STOPPED_BY) ? ended.slice(STOPPED_BY.length) : '' };
}
